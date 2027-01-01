/**
 * POST /api/v1/companies/{companyId}/invoices/{id}/send
 *
 * Full send pipeline. Renders the invoice PDF, allocates the F-series
 * number, issues the invoice (status sent + the journal entry when the
 * company books at issue), emails it to the customer (with a copy to the
 * company), archives the PDF as underlag, and emits invoice.sent. This is
 * :mark-sent + PDF + email + archival.
 *
 * Failure ordering (the same as the dashboard's internal
 * /api/invoices/[id]/send, so the two surfaces stay reconcilable):
 *
 *   1. Email service NOT configured → 503 INVOICE_SEND_EMAIL_NOT_CONFIGURED.
 *      Hard fail before any state changes.
 *   2. Customer has no email → 400 INVOICE_SEND_NO_CUSTOMER_EMAIL.
 *   3. Company settings missing → 404 INVOICE_SEND_COMPANY_SETTINGS_MISSING.
 *   4. Cancelled invoices are rejected: sending one would silently
 *      re-activate it (the status flip below has no race guard tightening
 *      `cancelled`). Returns 400 INVOICE_SEND_CANCELLED.
 *   5. Preflight PDF render (with a placeholder F-PREVIEW number) validates
 *      the rendering pipeline BEFORE consuming an F-series number. Fail →
 *      500 INVOICE_SEND_PDF_RENDER_FAILED, no number burned.
 *   6. ensureInvoiceNumber allocates the F-series number atomically.
 *      Fail → 500 INVOICE_SEND_NUMBER_ASSIGN_FAILED.
 *   6b. Auto-create an online payment link (extension-provided, e.g. Stripe)
 *      and persist it on the invoice row. Best-effort: a provider or persist
 *      failure never blocks the send; it surfaces as a PAYMENT_LINK_FAILED
 *      warning on the response once the email is delivered.
 *   7. Final PDF render with the real number.
 *   8. Issue BEFORE delivery (markInvoiceSentAndBook, the step :mark-sent,
 *      the dashboard send and the recurring auto-send share): status flip
 *      draft → sent (compare-and-set, the single-winner lock) and the
 *      journal entry (book-at-issue + real invoice), fail closed. A refused
 *      verifikat (a required dimension, an archived dimension value, a
 *      locked period) returns the engine's error with the invoice back in
 *      draft and nothing sent; a concurrent issuer answers 409
 *      INVOICE_UPDATE_NOT_DRAFT before any email.
 *   9. Email send via the email extension (Resend or SMTP). Fail with
 *      nothing booked → the invoice returns to draft and 502
 *      INVOICE_SEND_PROVIDER_FAILED (the number stays consumed, same
 *      orphan window as :mark-sent). Fail after the journal entry posted →
 *      502 INVOICE_SEND_ISSUED_NOT_DELIVERED: the invoice stays issued (a
 *      posted verifikat is never undone), its PDF is archived as underlag,
 *      and it is delivered another way.
 *      No clear answer from the provider (a timeout, a lost reply) → 502
 *      INVOICE_SEND_UNCONFIRMED: the mail may have arrived, so the invoice
 *      stays issued, booked or not, and step 10 runs as after a delivery.
 *  10. After delivery, best-effort: PDF link to the journal entry and the
 *      invoice.sent event; failures surface as `warnings`.
 *
 * Idempotent (mandatory Idempotency-Key). Dry-runnable: dry-run goes
 * through steps 1-5 (validation + preflight PDF) without allocating a
 * number, sending email, or mutating state.
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1InvoicerRouteRefusal, v1ValidationError } from '@/lib/api/v1/errors'
import { roleAllowsApiInput } from '@/lib/auth/invoicer-role'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import { invoicePartiesVerdict, simplifiedInvoiceWarning } from '@/lib/invoices/invoice-parties'
import { applyPaymentLinkToInvoice } from '@/lib/extensions/payment-links'
import { noMailDomains, noMailDomainsMeanwhile, noMailWarnings } from '@/lib/email/no-mail-domains'
import { getEmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailSubject,
  generateInvoiceEmailText,
} from '@/lib/email/invoice-templates'
import { resolveInvoiceEmailLook } from '@/lib/email/invoice-email-look'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import {
  archiveIssuedInvoicePdf,
  emailRefusal,
  issuable,
  lacksMomsRuta,
  issueStandingRefusal,
  markInvoiceSentAndBook,
  restoreUnbookedDraft,
} from '@/lib/invoices/issue-and-book-invoice'
import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import { refreshDraftRate } from '@/lib/invoices/refresh-draft-rate'
import { registrationIssueRefusal } from '@/lib/invoices/registration-issue'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import {
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
  InvoiceDeliverySnapshotError,
} from '@/lib/invoices/invoice-deliveries'
import {
  MAX_INVOICE_ATTACHMENTS,
  linkInvoiceAttachments,
  loadInvoiceEmailAttachments,
} from '@/lib/invoices/invoice-attachments'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  MAX_INVOICE_EMAIL_COPY_RECIPIENTS,
  findAdditionalInvoiceRecipientCollisions,
  invoiceEmailRecipientCount,
  resolveInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import { invoiceRequiresPaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { emitInvoiceSent } from '@/lib/invoices/invoice-sent-event'
import { guardSandbox } from '@/lib/sandbox/guard'
import { INVOICE_FULL_COLUMNS, INVOICE_ITEM_FULL_COLUMNS } from '@/lib/api/v1/invoice-columns'
import { InvoiceEmailOverrideShape } from '@/lib/api/schemas'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import type { CompanySettings, Customer, Invoice, InvoiceItem } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'
import { freeEmailLimitRefusal } from '@/lib/usage/free-email'

const InvoiceSendBody = z.object({
  additional_cc: z.array(z.string().trim().pipe(z.email().max(254)))
    .max(MAX_INVOICE_EMAIL_COPY_RECIPIENTS)
    .optional(),
  additional_bcc: z.array(z.string().trim().pipe(z.email().max(254)))
    .max(MAX_INVOICE_EMAIL_COPY_RECIPIENTS)
    .optional(),
  ...InvoiceEmailOverrideShape,
  attachment_document_ids: z.array(z.string().uuid())
    .max(MAX_INVOICE_ATTACHMENTS)
    .optional()
    .describe(
      'Ids of documents already in the company archive to attach to the invoice before it is sent (upload first via POST /documents). They are emailed after the invoice PDF, together with any files already attached to the draft, and stay with the invoice once it is sent.',
    ),
}).refine(
  (data) => (
    (data.additional_cc?.length ?? 0) + (data.additional_bcc?.length ?? 0)
    <= MAX_INVOICE_EMAIL_COPY_RECIPIENTS
  ),
  { path: ['additional_cc'] },
)

const InvoiceSendResponse = z.object({
  id: z.string().uuid(),
  invoice_number: z.string(),
  status: z.literal('sent'),
  total: z.number(),
  message_id: z.string().nullable(),
  sent_to: z.string(),
  cc: z.string().nullable().describe(
    'Deprecated compatibility field containing only the first CC recipient. Use cc_addresses for the complete delivery list.',
  ),
  cc_addresses: z.array(z.string()),
  journal_entry_id: z.string().uuid().nullable(),
  warnings: z
    .array(z.object({ code: z.string(), message: z.string() }))
    .optional(),
})

registerEndpoint({
  operation: 'invoices.send',
  method: 'POST',
  path: '/api/v1/companies/:companyId/invoices/:id/send',
  summary: 'Send a draft invoice to the customer by email.',
  description:
    'The full send pipeline: preflight PDF render → allocate F-series number atomically → final PDF render → issue: flip status to sent and post the journal entry (real invoice, unless defer_invoice_booking or kontantmetoden, where only an EU sale with vat_treatment reverse_charge books at issue; a deferred invoice is booked afterwards with POST /invoices/{id}/book) BEFORE the email, fail closed → email via the email extension (Resend or SMTP; the PDF, then the invoice\'s own attachments, copy to company) → archive PDF as underlag → emit invoice.sent. A refused journal entry returns the engine\'s error and nothing is sent; post-email failures surface as warnings.',
  useWhen:
    'You want Accounted to deliver the invoice to the customer via email. Kivra and Billo go through POST /invoices/{id}/send-digital-mailbox. Peppol e-invoices go through POST /invoices/{id}/send-peppol (check readiness first with GET /invoices/{id}/peppol; per-company access grant requested with POST /peppol/access-request or under Inställningar > Källor > E-faktura via Peppol (Settings > Sources > E-invoicing via Peppol); senders whose org number is not a personnummer (every legal form except enskild firma), standard invoices only, Swedish org-number buyers whose org number is not a personnummer, SEK with taxable Swedish VAT at 6/12/25 % only, no ROT/RUT deductions). A successful Peppol send issues the invoice itself, so do not call :mark-sent after it; only if it reports that the invoice was sent via Peppol but could not be marked as sent (issuance.ok=false) does :mark-sent complete the issuance. For invoices delivered through another channel (an external e-invoice provider, postal, own SMTP) use :mark-sent instead.',
  doNotUseFor:
    'Re-sending an already-sent invoice (returns 409 INVOICE_UPDATE_NOT_DRAFT). Sending a delivery note (400 INVOICE_SEND_DELIVERY_NOTE: it is marked sent with :mark-sent, never emailed). Sending a credit note (use the :credit endpoint to issue the kreditfaktura, then deliver its PDF yourself).',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'Email service must be configured: without RESEND_API_KEY + RESEND_FROM_EMAIL (or an SMTP relay via EMAIL_PROVIDER=smtp) the endpoint returns 503 INVOICE_SEND_EMAIL_NOT_CONFIGURED.',
    'Customer must have an email address. 400 INVOICE_SEND_NO_CUSTOMER_EMAIL otherwise.',
    'warnings holds RECIPIENT_DOMAIN_NO_MAIL when the domain of the customer or of a CC address receives no email by DNS, a mistyped one for example. The invoice was sent anyway: check the address. The dry run says it before the send. A DNS lookup that is slow or fails adds nothing.',
    'A faktura states the seller\'s and the buyer\'s name and address (ML 17 kap 24 §): 400 INVOICE_SEND_SELLER_ADDRESS_MISSING or INVOICE_SEND_BUYER_ADDRESS_MISSING before a number is allocated, on the same rule as :mark-sent. A förenklad faktura (at most 4 000 kr including VAT, or any amount from a seller outside the VAT register; never where the buyer in another EU country pays the VAT) may leave them out and is sent with warning SELLER_ADDRESS_MISSING or BUYER_ADDRESS_MISSING, but it must still identify the seller (name, organisationsnummer or VAT number), or it is refused with INVOICE_SEND_SELLER_ADDRESS_MISSING. An invoice to a private person needs neither unless it is construction work (a ROT or grön teknik line), and neither does a domestic sale without VAT from a VAT-registered company (an exempt supply, ML 17 kap 12 §).',
    'An invoice in a foreign currency states its Swedish VAT in SEK too (ML 17 kap 29 §). A draft that holds no exchange rate and none can be read returns 503 INVOICE_SEND_RATE_MISSING before a number is allocated, and stays a draft. When Riksbanken does not answer, retry shortly. A delivery or invoice date more than seven days ahead has no rate until at most seven days remain: wait, or change the date.',
    'An invoice without a customer (customer_id null, e.g. its customer was deleted) is refused with 409 INVOICE_CUSTOMER_MISSING before anything changes. Set customer_id on the draft or delete it.',
    'A draft that is changed while it is being issued is refused with 409 INVOICE_CHANGED_DURING_ISSUE: nothing is booked or sent and it stays a draft. Read it again, then retry with a new Idempotency-Key. A PATCH in that moment of nothing but the references, notes, delivery_address or qr_mode is not refused.',
    'A cancelled invoice is rejected (400 INVOICE_SEND_CANCELLED): its F-series number is preserved for compliance but the document is not a valid faktura.',
    'The journal entry is posted before the email leaves: a refusal (400 MANDATORY_DIMENSION_MISSING or DIMENSION_VALIDATION_FAILED, a locked period, ...) returns the engine\'s error, the invoice stays in `draft` and no email is sent. A verifikat the books already hold for the draft that it does not name is 409 VOUCHER_POSTED_NOT_LINKED (details.journal_entry_id): nothing is booked or sent, the dry run answers it too, link or reverse that verifikat first. An invoice date in the fiscal year right after the latest one, at most three months ahead, creates that year with the booking, unless the latest is the company\'s first, is shorter than twelve months and can be extended. Any other date that no fiscal year covers is 400 INVOICE_BOOK_NO_FISCAL_PERIOD (details.invoiceDate): create the fiscal year (POST /fiscal-periods), extend the first one (PATCH /fiscal-periods/{id}) or change the invoice date. Fix the cause and send again with a new Idempotency-Key (a 4xx is cached under the old one).',
    'Email failure with nothing booked (kontantmetoden, deferred booking, proforma) returns 502 INVOICE_SEND_PROVIDER_FAILED with the invoice back in `draft`; the F-series number stays consumed (same orphan window as :mark-sent). Email failure after the journal entry posted returns 502 INVOICE_SEND_ISSUED_NOT_DELIVERED: the invoice stays issued (`sent`, booked, PDF archived) and must be delivered another way; do not call :send again.',
    'Both of those mean that no email went out. 502 INVOICE_SEND_UNCONFIRMED means that the provider gave no clear answer, so the customer may already have the invoice: it stays issued (`sent`, details.journal_entry_id when booked), :send refuses it from then on. Ask the customer; if it did not arrive, deliver the PDF another way.',
    'After the email succeeds, archive-link/event failures become warnings on the response.',
    'additional_cc and additional_bcc require the API key user to be an owner or admin of the company.',
    'The deprecated cc response field contains only the first address. Use cc_addresses for the complete CC list.',
    'BCC recipients are retained only in the restricted delivery archive and are omitted from normal and dry-run responses.',
    'email_subject and email_body replace the subject and the message of this one email (the greeting and sign-off stay) and take the same placeholders as the company email texts; they are not stored on the invoice. Left out, the text written for the invoice in the app is used, when there is one. Empty or whitespace-only means the company or stock text.',
    'attachment_document_ids attaches existing documents of the same company (404 INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND for an unknown or foreign id); there is no upload here. At most 10 files and 25 MB together (400 INVOICE_ATTACHMENTS_TOO_MANY / INVOICE_ATTACHMENTS_TOO_LARGE). Once the invoice is sent its attachments are fixed and their documents can no longer be deleted (BFL retention).',
  ],
  example: {
    request: {
      additional_cc: ['case-owner@company.test'],
      additional_bcc: ['invoice-archive@company.test'],
    },
    response: {
      data: {
        id: '0e9c…',
        invoice_number: '2026-0042',
        status: 'sent',
        total: 12500,
        message_id: 're_abc123',
        sent_to: 'finance@acme.test',
        cc: 'billing@gnubok-user.test',
        cc_addresses: ['billing@gnubok-user.test'],
        journal_entry_id: '7b3a…',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'invoices:write',
  risk: 'high',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: InvoiceSendBody },
  response: { success: dataEnvelope(InvoiceSendResponse) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'invoices.send',
  async (request, ctx, params) => {
    const { id } = await params.params

    let rawBody: unknown = {}
    const bodyText = await request.text()
    if (bodyText) {
      try {
        rawBody = JSON.parse(bodyText)
      } catch {
        // A body that cannot be read as JSON is the caller's error: answered as a 400.
        return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: { field: 'body', message: 'Body is not valid JSON.' },
        })
      }
    }

    // Archived documents mailed with the invoice: what the dashboard does at
    // POST /api/invoices/[id]/attachments, a route the invoicing role does
    // not reach (lib/auth/invoicer-role.ts INVOICER_API_INPUT_ROUTES).
    // Refused before anything is read, dry run included.
    if (
      rawBody !== null &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      !roleAllowsApiInput(ctx.companyRole, 'invoices.send', rawBody as Record<string, unknown>)
    ) {
      return v1InvoicerRouteRefusal(ctx.log, ctx.requestId)
    }

    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }
    const invoiceId = idParse.data

    if (!z.string().uuid().safeParse(ctx.companyId).success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'companyId', message: 'companyId must be a UUID.' },
      })
    }

    // Sandbox demo never sends a real email: guard the whole pipeline
    // before any number is allocated or PDF is rendered.
    const blocked = await guardSandbox(ctx.supabase, ctx.companyId!)
    if (blocked) return blocked

    // Every plan emails: without email_send, up to the month's free emails (lib/usage/free-email.ts).
    const emailLimit = await freeEmailLimitRefusal(ctx.companyId!)
    if (emailLimit) {
      return await v1ErrorResponseFromCode(emailLimit.code, ctx.log, { requestId: ctx.requestId, details: emailLimit.details, messageSv: emailLimit.messageSv })
    }

    // Step 1: email service configured?
    const emailService = await getEmailService()
    if (!emailService.isConfigured()) {
      return v1ErrorResponseFromCode('INVOICE_SEND_EMAIL_NOT_CONFIGURED', ctx.log, {
        requestId: ctx.requestId,
      })
    }

    // Fetch invoice + customer + items. Uses the shared full projections so
    // the row feeding the PDF/email/journal entry cannot drift from what GET
    // returns: an earlier hand-rolled list here silently dropped
    // deduction_total, which made v1-sent ROT/RUT invoices overstate
    // "Att betala" (default_dimensions must also stay: createInvoiceJournalEntry
    // reads the bag off this row).
    const { data: invoice, error: fetchErr } = await ctx.supabase
      .from('invoices')
      .select(
        // Six more than the API projection (INVOICE_FULL_COLUMNS), for the
        // PDF, the email and the issue step only; the dry run leaves them out.
        // deduction_personnummer_encrypted: the PDF derives the masked
        // personnummer (YYYYMMDD-XXXX) from it. autogiro_payer_number: the
        // invoice says that the customer is debited and asks for no payment.
        // delivery_address: where the goods go. is_late_interest_invoice: a
        // räntefaktura states no dröjsmålsränta of its own. email_subject,
        // email_body: the text written for this invoice in the app.
        // The customer: every column the PDF and the email read
        // (__tests__/customer-columns.test.ts).
        `${INVOICE_FULL_COLUMNS}, deduction_personnummer_encrypted, autogiro_payer_number, delivery_address, is_late_interest_invoice, email_subject, email_body, customer:customers(id, name, contact_person, customer_number, email, customer_type, language, country, address_line1, address_line2, postal_code, city, address_state, org_number, vat_number, invoice_email_cc_addresses, invoice_email_bcc_addresses), items:invoice_items(${INVOICE_ITEM_FULL_COLUMNS})`,
      )
      .eq('company_id', ctx.companyId!)
      .eq('id', invoiceId)
      .maybeSingle()

    if (fetchErr) {
      return v1ErrorResponse(fetchErr, ctx.log, { requestId: ctx.requestId })
    }
    if (!invoice) {
      ctx.log.warn('invoices.send: not found', { invoiceId, companyId: ctx.companyId })
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'invoice' },
      })
    }

    const typed = invoice as unknown as Invoice & {
      customer?: Customer
      items?: InvoiceItem[]
    }

    // Step 4: cancelled invoices.
    if (typed.status === 'cancelled') {
      return v1ErrorResponseFromCode('INVOICE_SEND_CANCELLED', ctx.log, {
        requestId: ctx.requestId,
      })
    }

    // Reject already-sent: same contract as :mark-sent. Re-send is not a
    // supported v1 operation; use the dashboard or a fresh credit-and-reissue.
    if (typed.status !== 'draft') {
      return v1ErrorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctx.log, {
        requestId: ctx.requestId,
        details: { current_status: typed.status },
      })
    }

    const bodyResult = InvoiceSendBody.safeParse(rawBody)
    if (!bodyResult.success) return v1ValidationError(ctx, bodyResult.error)

    const notEmailed = emailRefusal(typed)
    if (notEmailed) return v1ErrorResponseFromCode(notEmailed.code, ctx.log, { requestId: ctx.requestId })

    // Reject credit notes. `:credit` creates them atomically in 'sent' state
    // with their own number: there is no v1 path that produces a draft
    // credit note, so reaching :send with one is an import or a misuse.
    // Allowing it would give a credit note an F-series number; ML 17 kap
    // 22-23§ require (a) a distinct kreditfaktura series and (b) an explicit
    // back-reference to the original invoice's löpnummer: neither enforced by
    // this route. Any future "send a credit note" v1 path MUST honor both.
    if (isCreditNoteDocument(typed)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'credited_invoice_id',
          message:
            'Credit notes cannot be sent via this endpoint. Use POST /invoices/{id}/credit, which creates and issues the credit note atomically. It sends nothing to the customer: deliver its PDF yourself.',
        },
      })
    }

    // Step 2: customer email. A draft whose customer was deleted (crm#263)
    // has no buyer at all: say that, not "no email".
    if (invoiceLacksCustomer(typed)) {
      return v1ErrorResponseFromCode('INVOICE_CUSTOMER_MISSING', ctx.log, {
        requestId: ctx.requestId,
      })
    }
    const customer = typed.customer
    if (!customer?.email?.trim() || !EMAIL_PATTERN.test(customer.email.trim())) {
      return v1ErrorResponseFromCode('INVOICE_SEND_NO_CUSTOMER_EMAIL', ctx.log, {
        requestId: ctx.requestId,
        details: { customer_id: typed.customer_id },
      })
    }

    // Step 3: company settings. The whole CompanySettings shape is passed to
    // the InvoicePDF template: header info, bank details, contact, address,
    // entity type. `select('*')` is intentional: CompanySettings is a flat
    // owner-facing config object with no sensitive columns today (no API
    // tokens, no billing data: those live in scoped tables). If a future
    // migration adds a sensitive column, the right fix is to put it in a
    // separate table, not retrofit a column allow-list here.
    const { data: company, error: companyErr } = await ctx.supabase
      .from('company_settings')
      .select('*')
      .eq('company_id', ctx.companyId!)
      .maybeSingle()
    if (companyErr || !company) {
      return v1ErrorResponseFromCode('INVOICE_SEND_COMPANY_SETTINGS_MISSING', ctx.log, {
        requestId: ctx.requestId,
      })
    }
    const settings = company as CompanySettings & { accounting_method?: string }
    if (lacksMomsRuta(typed, settings)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'moms_ruta',
          message: 'Invoice has no moms_ruta set: send its items with PATCH /invoices/{id} or re-create it via POST /invoices.',
        },
      })
    }
    const paymentAccountRequired = invoiceRequiresPaymentAccount(typed)
    // The rate the invoice is issued at (no-op in kronor).
    await refreshDraftRate(ctx.supabase, ctx.companyId!, typed, { persist: !ctx.dryRun })
    // Freeze the chosen bank account's payee at issue (no-op without a choice).
    const payeeSnapshot = await snapshotInvoicePayee(ctx.supabase, ctx.companyId!, typed, { persist: !ctx.dryRun })
    if (!payeeSnapshot.ok) {
      return v1ErrorResponseFromCode(payeeSnapshot.code, ctx.log, {
        requestId: ctx.requestId,
        details: payeeSnapshot.details,
      })
    }
    typed.payment_details = payeeSnapshot.payee
    const refused = issuable(typed, settings) ?? (await registrationIssueRefusal(ctx.supabase, ctx.companyId!, typed))
    if (refused) {
      return v1ErrorResponseFromCode(refused.code, ctx.log, {
        requestId: ctx.requestId,
        details: refused.details,
      })
    }

    const hasAdditionalRecipients =
      (bodyResult.data.additional_cc?.length ?? 0) > 0
      || (bodyResult.data.additional_bcc?.length ?? 0) > 0
    // Fixed recipients are owner/admin-approved company routing. A fresh role
    // check is required only when this request introduces another recipient.
    if (hasAdditionalRecipients) {
      const { data: membership, error: membershipError } = await ctx.supabase
        .from('company_members')
        .select('role')
        .eq('company_id', ctx.companyId!)
        .eq('user_id', ctx.userId)
        .maybeSingle()

      if (membershipError) {
        ctx.log.error('invoices.send: failed to authorize custom recipients', membershipError)
        return v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
          requestId: ctx.requestId,
        })
      }
      if (!membership || !['owner', 'admin'].includes(membership.role)) {
        return v1ErrorResponseFromCode('FORBIDDEN', ctx.log, {
          requestId: ctx.requestId,
          details: { required_roles: ['owner', 'admin'] },
        })
      }
    }

    const recipientInput = {
      to: customer.email,
      configuredCc: settings.invoice_email_cc_addresses,
      configuredBcc: settings.invoice_email_bcc_addresses,
      customerCc: customer.invoice_email_cc_addresses,
      customerBcc: customer.invoice_email_bcc_addresses,
      additionalCc: bodyResult.data.additional_cc,
      additionalBcc: bodyResult.data.additional_bcc,
    }
    const recipientCollisions = findAdditionalInvoiceRecipientCollisions(recipientInput)
    if (recipientCollisions.length > 0) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'recipients', collisions: recipientCollisions },
      })
    }
    const recipients = resolveInvoiceEmailRecipients(recipientInput)
    if (recipients.to.length === 0) {
      return v1ErrorResponseFromCode('INVOICE_SEND_NO_CUSTOMER_EMAIL', ctx.log, {
        requestId: ctx.requestId,
        details: { customer_id: typed.customer_id },
      })
    }
    if (exceedsInvoiceEmailRecipientLimit(recipients)) {
      return v1ErrorResponseFromCode('INVOICE_SEND_TOO_MANY_RECIPIENTS', ctx.log, {
        requestId: ctx.requestId,
        details: { recipient_count: invoiceEmailRecipientCount(recipients) },
      })
    }
    const items = (typed.items ?? []).slice().sort((a, b) => a.sort_order - b.sort_order)
    // Credit notes are rejected above, so originalInvoiceNumber is never
    // needed on this code path. Kept undefined to satisfy the InvoicePDF
    // signature (it tolerates undefined for non-credit-notes).
    const originalInvoiceNumber: string | undefined = undefined

    // Step 5: preflight PDF render. Validate the pipeline with a placeholder
    // number BEFORE consuming an F-series number.
    const isFreshAllocation = !typed.invoice_number
    if (isFreshAllocation) {
      try {
        await renderInvoicePdfBuffer({
          supabase: ctx.supabase,
          companyId: ctx.companyId!,
          invoice: { ...(typed as Invoice), invoice_number: 'F-PREVIEW' },
          customer,
          items,
          company: settings,
          originalInvoiceNumber,
          paymentAccountRequired,
        })
      } catch (err) {
        ctx.log.error('invoices.send: preflight PDF render failed', err as Error, {
          invoiceId,
          companyId: ctx.companyId,
        })
        return v1ErrorResponseFromCode('INVOICE_SEND_PDF_RENDER_FAILED', ctx.log, {
          requestId: ctx.requestId,
        })
      }
    }

    // Step 5b: the files the invoice carries (crm#1269). Requested documents
    // are attached first (checked only, on a dry run); the whole set is then
    // read before a number is allocated or anything is issued, so a missing
    // or oversized file stops the send while nothing irreversible happened.
    const attachments = await linkInvoiceAttachments(
      ctx.supabase,
      ctx.companyId!,
      invoiceId,
      bodyResult.data.attachment_document_ids ?? [],
      { dryRun: ctx.dryRun },
    )
    if (!attachments.ok) {
      return v1ErrorResponseFromCode(attachments.code, ctx.log, { requestId: ctx.requestId })
    }

    if (ctx.dryRun) {
      // A verifikat already posted for the draft: the issue step below
      // refuses it, so the dry run answers the same.
      const standing = await issueStandingRefusal(ctx.supabase, ctx.companyId!, typed, settings, false, ctx.log)
      if (standing) {
        return v1ErrorResponseFromCode(standing.code, ctx.log, {
          requestId: ctx.requestId,
          ...(standing.details ? { details: standing.details } : {}),
        })
      }
      // Dry-run stops here. Validated everything that doesn't have side
      // effects; preview the would-be sent state.
      const {
        deduction_personnummer_encrypted: _personnummer,
        autogiro_payer_number: _payerNumber,
        delivery_address: _deliveryAddress,
        is_late_interest_invoice: _lateInterestInvoice,
        ...previewFields
      } = typed
      delete previewFields.email_subject
      delete previewFields.email_body
      const response = dryRunPreview(
        {
          ...previewFields,
          status: 'sent' as const,
          invoice_number: typed.invoice_number ?? '(allocated atomically on commit)',
          would_send_to: customer.email,
          would_cc: recipients.cc[0] ?? null,
          would_cc_addresses: recipients.cc,
          would_attach: attachments.value.map((a) => a.file_name),
          would_create_journal_entry: issueBooksDocument(typed, settings),
          accounting_method: settings.accounting_method ?? 'accrual',
          preflight_pdf_render: 'ok',
          ...noMailWarnings(await noMailDomains([...recipients.to, ...recipients.cc]), 'invoice'),
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
      response.headers.set('Cache-Control', 'private, no-store')
      return response
    }

    // Asked beside the send and read once the email has left: a warning never
    // holds an invoice up. Never a blind copy: the answer names only the CC.
    const knownNoMail = noMailDomainsMeanwhile([...recipients.to, ...recipients.cc])

    const extraAttachments = await loadInvoiceEmailAttachments(ctx.supabase, ctx.companyId!, invoiceId)
    if (!extraAttachments.ok) {
      return v1ErrorResponseFromCode(extraAttachments.code, ctx.log, { requestId: ctx.requestId })
    }

    let deliveryId: string
    try {
      deliveryId = await reserveInvoiceDelivery({
        supabase: ctx.supabase,
        companyId: ctx.companyId!,
        userId: ctx.userId,
        invoiceId,
      })
    } catch (err) {
      ctx.log.error('invoices.send: delivery reservation failed', err as Error, {
        invoiceId,
        companyId: ctx.companyId,
      })
      return v1ErrorResponseFromCode('INVOICE_SEND_SNAPSHOT_FAILED', ctx.log, {
        requestId: ctx.requestId,
        details: { retryable: err instanceof InvoiceDeliverySnapshotError },
      })
    }

    // Step 6: allocate F-series number atomically.
    try {
      await ensureInvoiceNumber(ctx.supabase, ctx.companyId!, typed as Invoice)
    } catch (err) {
      ctx.log.error('invoices.send: ensureInvoiceNumber failed', err as Error, {
        invoiceId,
        companyId: ctx.companyId,
      })
      const failure = invoiceNumberingFailure(err, 'INVOICE_SEND_NUMBER_ASSIGN_FAILED')
      return v1ErrorResponseFromCode(failure.code, ctx.log, {
        requestId: ctx.requestId,
        ...(failure.details ? { details: failure.details } : {}),
      })
    }

    // Step 7: final PDF render with the assigned number. typed.invoice_number
    // was mutated by ensureInvoiceNumber. Re-read to be safe. A re-read
    // failure (transient connection error) is non-fatal: `typed.invoice_number`
    // was just written by the RPC in step 6, so it's the authoritative
    // in-memory value. Log a warning and fall back.
    const { data: numbered, error: reReadErr } = await ctx.supabase
      .from('invoices')
      .select('invoice_number')
      .eq('id', invoiceId)
      .eq('company_id', ctx.companyId!)
      .single()
    if (reReadErr) {
      ctx.log.warn(
        'invoices.send: re-read after number allocation failed, falling back to in-memory value',
        {
          invoiceId,
          companyId: ctx.companyId,
          err: reReadErr,
        },
      )
    }
    const finalInvoiceNumber =
      (numbered as { invoice_number?: string } | null)?.invoice_number ?? typed.invoice_number

    // Step 6b: auto-create an online payment link (extension-provided, e.g.
    // Stripe) now that the number exists, so the email button and PDF QR
    // carry it. Failure degrades to a PAYMENT_LINK_FAILED warning: the
    // faktura is legally valid without a link. The helper mirrors the link
    // onto the in-memory row only after a successful persist so a link on
    // the PDF can always be matched back to the row.
    const { failure: paymentLinkFailure } = await applyPaymentLinkToInvoice(
      ctx.supabase,
      ctx.companyId!,
      ctx.userId,
      typed as Invoice,
      ctx.log,
      {
        invoiceNumber: finalInvoiceNumber,
        logPrefix: 'invoices.send: ',
        logContext: { invoiceId },
      },
    )

    // Also override `status` to 'sent' on the in-memory copy. The actual DB
    // flip happens at step 9a (after email delivery), but if we render with
    // the stale 'draft' status the customer receives a PDF stamped
    // "UTKAST".
    const renderableInvoice: Invoice = {
      ...(typed as Invoice),
      invoice_number: finalInvoiceNumber,
      status: 'sent',
    }

    let pdfBuffer: Buffer
    try {
      pdfBuffer = (
        await renderInvoicePdfBuffer({
          supabase: ctx.supabase,
          companyId: ctx.companyId!,
          invoice: renderableInvoice,
          customer,
          items,
          company: settings,
          originalInvoiceNumber,
          paymentAccountRequired,
          payee: typed.payment_details ?? null,
        })
      ).buffer
    } catch (err) {
      // F-series number IS consumed at this point (orphan window).
      ctx.log.error('invoices.send: final PDF render failed AFTER number allocation', err as Error, {
        invoiceId,
        companyId: ctx.companyId,
        invoiceNumber: finalInvoiceNumber,
      })
      return v1ErrorResponseFromCode('INVOICE_SEND_PDF_RENDER_FAILED', ctx.log, {
        requestId: ctx.requestId,
      })
    }

    // Step 8: issue BEFORE delivery, fail closed: status draft -> sent and
    // the journal entry through the one issue step :mark-sent, the dashboard
    // send and the recurring auto-send share. A refused verifikat stops here
    // with the invoice back in draft and nothing sent; the compare-and-set
    // stops a concurrent issuer before it emails the customer.
    const issued = await markInvoiceSentAndBook({
      supabase: ctx.supabase,
      companyId: ctx.companyId!,
      userId: ctx.userId,
      invoice: { ...typed, invoice_number: finalInvoiceNumber ?? typed.invoice_number },
      settings,
      log: ctx.log,
    })
    if (!issued.ok) {
      if (issued.errorCode === 'INVOICE_MARK_SENT_RACE') {
        return v1ErrorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctx.log, {
          requestId: ctx.requestId,
          details: { current_status: 'sent' },
        })
      }
      if (isBookkeepingError(issued.bookingError)) {
        return v1ErrorResponse(issued.bookingError, ctx.log, { requestId: ctx.requestId })
      }
      // An invoice date without an open fiscal year: INVOICE_BOOK_NO_FISCAL_PERIOD
      // (details.invoiceDate) or, in a closed year, PERIOD_LOCKED.
      return v1ErrorResponseFromCode(issued.errorCode, ctx.log, {
        requestId: ctx.requestId,
        ...(issued.details ? { details: issued.details } : issued.reason ? { details: { reason: issued.reason } } : {}),
        ...(issued.messageSv ? { messageSv: issued.messageSv, messageEn: issued.messageEn } : {}),
      })
    }
    const journalEntryId = issued.journalEntryId
    const warnings: { code: string; message: string }[] = issued.partialFailures.map((failure) => ({
      code:
        failure.step === 'journal_link'
          ? 'JOURNAL_ENTRY_ID_WRITEBACK_FAILED'
          : failure.step === 'accrual_schedules'
            ? 'ACCRUAL_SCHEDULES_FAILED'
            : failure.step.toUpperCase(),
      message: failure.reason,
    }))
    // A förenklad faktura issued without the seller's or the buyer's name or
    // address (crm#2080).
    const partiesWarning = simplifiedInvoiceWarning(invoicePartiesVerdict(typed, typed.customer, settings))
    if (partiesWarning) warnings.push({ code: partiesWarning.code, message: partiesWarning.message_sv })

    // The email did not go out after the invoice was issued. With nothing
    // booked, nothing irreversible happened: the draft is restored and the
    // old retryable error returned. With a posted journal entry (never
    // undone) the invoice stays issued: finished the way :mark-sent finishes
    // one (PDF archived as underlag) and the caller delivers it another way.
    const issuedButNotDelivered = async (whenNothingBooked: () => Promise<Response>) => {
      if (!journalEntryId && (await restoreUnbookedDraft(ctx.supabase, ctx.companyId!, invoiceId, ctx.log))) {
        return whenNothingBooked()
      }
      const archiveFailure = await archiveIssuedInvoicePdf({
        supabase: ctx.supabase,
        companyId: ctx.companyId!,
        userId: ctx.userId,
        invoice: typed,
        settings,
        journalEntryId,
        log: ctx.log,
      })
      try {
        await emitInvoiceSent({
          supabase: ctx.supabase,
          companyId: ctx.companyId!,
          userId: ctx.userId,
          invoice: renderableInvoice,
          settings,
          log: ctx.log,
        })
      } catch (err) {
        ctx.log.error('invoice.sent emit failed', err as Error, { invoiceId, companyId: ctx.companyId })
      }
      return v1ErrorResponseFromCode('INVOICE_SEND_ISSUED_NOT_DELIVERED', ctx.log, {
        requestId: ctx.requestId,
        details: {
          journal_entry_id: journalEntryId,
          ...(archiveFailure ? { failure_steps: [archiveFailure.step] } : {}),
        },
      })
    }

    // Step 9: send the email. Delivery notes AND credit notes were rejected
    // earlier so docType is 'invoice' or 'proforma' here.
    const filename = invoicePdfFilename({
      companyName: settings.company_name,
      customerName: customer.name,
      invoiceNumber: finalInvoiceNumber,
      invoiceId: typed.id,
      invoiceDate: typed.invoice_date,
      documentType: typed.document_type,
    })

    // API-key context: no signed-in user to fall back to for Reply-To.
    const replyTo = resolveInvoiceReplyTo(settings)
    const emailData = {
      invoice: renderableInvoice,
      customer,
      ...(await resolveInvoiceEmailLook(settings, { supabase: ctx.supabase, companyId: ctx.companyId!, invoice: typed })),
      replyTo,
      // This send's own subject and message; not stored on the invoice.
      overrides: { subject: bodyResult.data.email_subject, body: bodyResult.data.email_body },
    }
    const subject = generateInvoiceEmailSubject(emailData)
    const html = generateInvoiceEmailHtml(emailData)
    const text = generateInvoiceEmailText(emailData)
    let result
    try {
      result = await sendTrackedInvoiceEmail({
        supabase: ctx.supabase,
        emailService,
        companyId: ctx.companyId!,
        userId: ctx.userId,
        invoiceId,
        deliveryId,
        to: recipients.to,
        cc: recipients.cc,
        bcc: recipients.bcc,
        subject,
        html,
        text,
        replyTo,
        fromName: settings.company_name ?? undefined,
        from: await resolveInvoiceSender(ctx.supabase, ctx.companyId!, settings.company_name),
        filename,
        pdfBuffer,
        extraAttachments: extraAttachments.value,
      })
    } catch (err) {
      ctx.log.error('invoices.send: delivery snapshot failed before email', err as Error, {
        invoiceId,
        companyId: ctx.companyId,
      })
      return issuedButNotDelivered(() =>
        v1ErrorResponseFromCode('INVOICE_SEND_SNAPSHOT_FAILED', ctx.log, {
          requestId: ctx.requestId,
          details: { retryable: err instanceof InvoiceDeliverySnapshotError },
        }),
      )
    }

    const outcome = sendOutcome(result)
    if (outcome === 'refused') {
      if (result.trackingWarning) {
        ctx.log.warn('invoices.send: failed delivery snapshot not reconciled', {
          invoiceId,
          companyId: ctx.companyId,
          deliveryId: result.deliveryId,
          warning: result.trackingWarning,
        })
      }
      ctx.log.error('invoices.send: email provider failed', new Error(result.error ?? 'unknown'), {
        invoiceId,
        companyId: ctx.companyId,
      })
      return issuedButNotDelivered(() =>
        v1ErrorResponseFromCode('INVOICE_SEND_PROVIDER_FAILED', ctx.log, {
          requestId: ctx.requestId,
        }),
      )
    }

    // ── POINT OF NO RETURN ────────────────────────────────────────────
    // The email has left, or may have: with no clear answer from the provider
    // the invoice stays issued and is finished the same way, and the answer
    // says so at the end. Subsequent failures surface as warnings.
    if (result.trackingWarning) {
      ctx.log.warn('invoices.send: delivery snapshot not finalized', {
        invoiceId,
        companyId: ctx.companyId,
        deliveryId: result.deliveryId,
      })
      warnings.push({
        code: 'DELIVERY_HISTORY_FINALIZE_FAILED',
        message: 'The delivery snapshot exists but could not be finalized. Reconcile the pending delivery record.',
      })
    }

    if (paymentLinkFailure) {
      warnings.push({ code: 'PAYMENT_LINK_FAILED', message: paymentLinkFailure })
    }
    warnings.push(...(noMailWarnings(knownNoMail(), 'invoice').warnings ?? []))

    const isRealInvoice = !typed.document_type || typed.document_type === 'invoice'

    // Step 10: link the already archived exact delivery PDF to the entry.
    if (isRealInvoice && journalEntryId) {
      try {
        await linkToJournalEntry(
          ctx.supabase,
          ctx.companyId!,
          result.documentId,
          journalEntryId,
          // The delivered PDF of this invoice on the invoice's own verifikat.
          linkBasisColumns('system_derived'),
        )
      } catch (err) {
        ctx.log.error('invoices.send: archived PDF journal link failed', err as Error, {
          invoiceId,
          companyId: ctx.companyId,
        })
        warnings.push({
          code: 'PDF_JOURNAL_LINK_FAILED',
          message: 'The exact sent PDF was archived but could not be linked to the journal entry.',
        })
      }
    }

    // Step 10b: emit invoice.sent.
    try {
      await emitInvoiceSent({
        supabase: ctx.supabase,
        companyId: ctx.companyId!,
        userId: ctx.userId,
        invoice: renderableInvoice,
        settings,
        log: ctx.log,
      })
    } catch (err) {
      ctx.log.error('invoice.sent emit failed', err as Error, {
        invoiceId,
        companyId: ctx.companyId,
      })
      warnings.push({
        code: 'EVENT_EMIT_FAILED',
        message: 'invoice.sent event did not reach the bus; downstream subscribers may miss this transition.',
      })
    }

    if (outcome === 'unknown') {
      ctx.log.error('invoices.send: email provider gave no clear answer', new Error(result.error ?? 'unknown'), {
        invoiceId,
        companyId: ctx.companyId,
        deliveryId: result.deliveryId,
      })
      return v1ErrorResponseFromCode('INVOICE_SEND_UNCONFIRMED', ctx.log, {
        requestId: ctx.requestId,
        details: {
          status: 'sent',
          journal_entry_id: journalEntryId,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      })
    }

    ctx.log.info('invoices.send success', {
      invoiceId,
      companyId: ctx.companyId,
      userId: ctx.userId,
      invoiceNumber: finalInvoiceNumber,
      recipientCounts: {
        to: recipients.to.length,
        cc: recipients.cc.length,
      },
      journalEntryId,
      hadWarnings: warnings.length > 0,
    })

    return ok(
      {
        id: invoiceId,
        invoice_number: finalInvoiceNumber ?? typed.invoice_number ?? null,
        status: 'sent' as const,
        total: typed.total,
        message_id: result.messageId ?? null,
        sent_to: customer.email,
        cc: recipients.cc[0] ?? null,
        cc_addresses: recipients.cc,
        journal_entry_id: journalEntryId,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      {
        requestId: ctx.requestId,
        headers: { 'Cache-Control': 'private, no-store' },
      },
    )
  },
  { requireIdempotencyKey: true },
)
