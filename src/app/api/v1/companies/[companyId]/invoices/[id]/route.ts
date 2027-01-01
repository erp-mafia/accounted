/**
 * /api/v1/companies/{companyId}/invoices/{id}: invoice detail + draft update.
 *
 * GET: full invoice record. ?expand=items,payments controls embedding.
 * PATCH: partial update on DRAFT invoices only. Allowed fields are the
 *         "metadata" subset (dates, references, notes, default_dimensions)
 *         plus an OPTIONAL `items` array: when present, it fully REPLACES
 *         the draft's line items and totals/VAT are recomputed via the
 *         shared buildInvoiceWriteData against the invoice's EXISTING
 *         customer; when omitted, items are untouched. customer_id,
 *         currency, and document_type remain immutable: changing those
 *         means delete-and-recreate (drafts are cheap). Returns
 *         409 INVOICE_UPDATE_NOT_DRAFT (reusing existing code) if the
 *         invoice is not in draft status.
 *
 *         Idempotent (mandatory Idempotency-Key) and dry-runnable.
 * DELETE: remove a DRAFT invoice. Unnumbered drafts are hard deleted (no
 *         F-series number was consumed, so no gap arises); numbered drafts
 *         are makulerade (status flips to 'cancelled', the number is
 *         retained so the F-series stays gap-free). Non-drafts return 409
 *         INVOICE_DELETE_NOT_DRAFT: sent / paid invoices are immutable and
 *         must be reversed via POST /:id/credit instead.
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { defineExpand, parseExpand } from '@/lib/api/v1/expand'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import {
  DeductionBuyersResponse,
  INVOICE_FULL_COLUMNS,
  INVOICE_ITEM_FULL_COLUMNS,
  InvoiceItemSchema,
} from '@/lib/api/v1/invoice-columns'
import { DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import {
  CreateInvoiceItemSchema,
  InvoiceDesignIdSchema,
  InvoiceQrModeSchema,
  InvoiceVatOverrideShape,
  OwnDeductionAmountSchema,
} from '@/lib/api/schemas'
import { isCompanyInvoiceDesign } from '@/lib/invoices/invoice-designs'
import { storedVatOverride, type InvoiceVatTreatmentOverride } from '@/lib/invoices/invoice-vat-override'
import { InvoiceDeliveryAddressSchema } from '@/lib/invoices/delivery-address'
import { buildInvoiceWriteData, type InvoiceWriteItemInput } from '@/lib/invoices/build-invoice-write'
import {
  fetchApiDeductionBuyers,
  storedDeductionBuyers,
  withDeductionBuyers,
  withoutSealedNumbers,
} from '@/lib/invoices/deduction-buyers-stored'
import { fetchOwnDeduction } from '@/lib/invoices/own-deduction-stored'
import { logCustomerPersonalNumberReveal } from '@/lib/customers/protect-personal-number'
import { isEditableInvoiceDraft } from '@/lib/invoices/is-editable-draft'
import { effectiveQuoteStatus } from '@/lib/invoices/quote-status'
import { effectiveInvoiceStatus, type OverdueInvoiceInput } from '@/lib/invoices/overdue'
import { deleteDraftInvoice } from '@/lib/invoices/delete-draft-invoice'
import { invoiceRateDay } from '@/lib/invoices/invoice-rate-day'
import { refreshDraftRate, type DraftRateFields } from '@/lib/invoices/refresh-draft-rate'
import { replaceInvoiceItems } from '@/lib/invoices/replace-invoice-items'
import { resolveInvoicePayeeChoice } from '@/lib/invoices/invoice-payee'
import { withAmountToPay, type AmountToPayRow } from '@/lib/invoices/amount-to-pay-fields'
import { PAYMENT_REFERENCE_PITFALL, type PaymentReferenceRow } from '@/lib/invoices/payment-reference-fields'
import { INVOICE_REMINDER_PITFALL } from '@/lib/invoices/reminder-fields'
import { withInvoiceReadFields } from '@/lib/invoices/read-fields'
import type { Currency, InvoiceDocumentType } from '@/types'
import { isoDateSchema } from '@/lib/invariants/zod'

// Allowed PATCH fields for a draft invoice. Excludes customer_id / currency /
// document_type (structural: change via delete + recreate), invoice_number
// (allocated server-side), all computed totals, and status (state machine:
// use action verbs in PR-B-2b). `items` is OPTIONAL: when present it fully
// replaces the line set (delete + reinsert, totals recomputed); when omitted
// the items are unchanged. Note this differs from the cookie route, where
// items is required: a v1 metadata-only PATCH must keep working without it.
const V1PatchDraftInvoiceSchema = z.object({
  invoice_date: isoDateSchema.optional(),
  due_date: isoDateSchema.optional(),
  delivery_date: z.union([isoDateSchema, z.null()]).optional(),
  your_reference: z.union([z.string(), z.null()]).optional(),
  our_reference: z.union([z.string(), z.null()]).optional(),
  notes: z.union([z.string(), z.null()]).optional(),
  // Leveransadress (crm#1547); null or {} clears it.
  delivery_address: InvoiceDeliveryAddressSchema.nullable().optional(),
  // Project/cost-centre tagging ({"6":"P001"}): replaces the whole bag.
  // Send {} to clear all tags. Codes are validated against the dimension
  // registry when the invoice posts at :send, not here.
  default_dimensions: DimensionsBagSchema.optional(),
  // Which of the company's bank accounts the invoice asks the customer to
  // pay to. null = back to the per-currency default. Must be one of the
  // company's payee accounts, usable for the invoice currency.
  payment_cash_account_id: z.union([z.string().uuid(), z.null()]).optional(),
  // The one payment QR code this invoice prints, overriding the company's
  // invoice_qr_mode; null = back to the company default.
  qr_mode: InvoiceQrModeSchema.nullable().optional(),
  invoice_design_id: InvoiceDesignIdSchema.optional(),
  // Per-invoice VAT treatment (#2906), same fields and rules as POST
  // /invoices. A pair: sending either replaces both; omitting both keeps the
  // draft's. Changing it re-decides the VAT of the current lines (rebuilt
  // through the same builder) even when items is omitted.
  ...InvoiceVatOverrideShape,
  // The ROT or RUT to deduct when it is less than the lines give, as on POST
  // /invoices; null = the full deduction again. Omitting it keeps the draft's.
  deduction_amount: OwnDeductionAmountSchema.nullable().optional(),
  // FULL REPLACE when present. Same item shape as POST /invoices (article
  // linkage, ROT/RUT lines, accrual periods, per-line dimensions included).
  items: z.array(CreateInvoiceItemSchema).min(1, 'At least one item is required').optional(),
})

// Loose schema: detail responses carry many fields, and pinning the exact
// types in the registry is overkill until Phase 2 PR-B introduces writes
// that reuse the schema for validation.
const InvoiceDetail = z.object({
  id: z.string().uuid(),
  invoice_number: z.string().nullable(),
  // Self-billed sales: the customer's number; invoice_number stays null.
  external_invoice_number: z.string().nullable().optional(),
  is_self_billed: z.boolean().optional(),
  customer_id: z.string().uuid(),
  invoice_date: z.string(),
  due_date: z.string(),
  status: z.string(),
  document_type: z.string(),
  // Quotes only (null otherwise). quote_status is the EFFECTIVE decision:
  // open | accepted | declined | expired, where expired is derived from
  // valid_until and never stored.
  valid_until: z.string().nullable().optional(),
  quote_status: z.string().nullable().optional(),
  quote_decided_at: z.string().nullable().optional(),
  // Made under a VAT registration in another country: which one, and the
  // number the invoice prints. Null under the Swedish number.
  vat_registration_id: z.string().uuid().nullable().optional(),
  seller_vat_number: z.string().nullable().optional(),
  currency: z.string(),
  total: z.number(),
  // The invoice's own "Att betala" (crm#1487): total after öresavrundning and
  // any ROT/RUT deduction, as its PDF prints it. Negative on a credit note.
  amount_to_pay: z.number(),
  // The öresavrundning row the PDF prints, 0 when none (SEK only).
  ore_rounding_amount: z.number(),
  // The invoice's rounding choice. Frozen when it is issued; null only on a
  // draft (it follows the company setting until issued).
  ore_rounding: z.boolean().nullable().optional(),
  // On the partial credit note that credits the last of its invoice, and on
  // the credit note of a whole paid one (0 when the payment left none): the
  // öresavrundning of the invoice it takes back. Null on any other document.
  credited_ore_rounding: z.number().nullable().optional(),
  remaining_amount: z.number(),
  // The reference the invoice asks the payer to quote, as its PDF prints it
  // (crm#1886): ocr = the digits of invoice_number plus a Luhn check digit,
  // invoice_number = the number as it is. Both null on a document that asks
  // for no payment under a reference. On GET; the draft update leaves them
  // out (a draft has no number to build one from).
  payment_reference: z.string().nullable().optional(),
  payment_reference_type: z.enum(['ocr', 'invoice_number']).nullable().optional(),
  // The reminders Accounted sent for it (lib/invoices/reminder-fields.ts): the
  // latest one's level (1 to 3) and time, null when none, and how many. On
  // GET; the draft update leaves them out (a draft is never reminded).
  reminder_level: z.number().int().nullable().optional(),
  reminder_sent_at: z.string().nullable().optional(),
  reminder_count: z.number().int().optional(),
  // On GET, and only when two or more buyers share the skattereduktion.
  deduction_buyers: DeductionBuyersResponse.optional(),
  paid_at: z.string().nullable(),
  created_at: z.string(),
})

// Explicit projections, shared with the create route so create/detail/patch
// responses never drift.
const INVOICE_DETAIL_COLUMNS = INVOICE_FULL_COLUMNS

const CUSTOMER_DETAIL_COLUMNS =
  'id, name, customer_type, email, phone, address_line1, address_line2, postal_code, city, address_state, country, org_number, vat_number, vat_number_validated, default_payment_terms, notes, archived_at, created_at, updated_at'

const CustomerOnInvoice = z.object({
  id: z.string().uuid(),
  name: z.string(),
  customer_type: z.string().describe('individual, swedish_business, eu_business or non_eu_business.'),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  address_line1: z.string().nullable(),
  address_line2: z.string().nullable(),
  postal_code: z.string().nullable(),
  city: z.string().nullable(),
  address_state: z.string().nullable().describe('State or province of a US or Canadian address.'),
  country: z.string().nullable(),
  org_number: z.string().nullable(),
  vat_number: z.string().nullable(),
  vat_number_validated: z.boolean().describe('true: VIES answered that the VAT number is valid when it was last checked.'),
  default_payment_terms: z.number().int().nullable().describe('Days.'),
  notes: z.string().nullable(),
  archived_at: z.string().nullable().describe('Null while the customer is active.'),
  created_at: z.string(),
  updated_at: z.string(),
})

const INVOICE_ITEM_COLUMNS = INVOICE_ITEM_FULL_COLUMNS

// Payment projection: drops invoice_id (redundant on the parent), user_id,
// company_id (internal scoping).
const INVOICE_PAYMENT_COLUMNS =
  'id, payment_date, amount, currency, exchange_rate, exchange_rate_difference, journal_entry_id, transaction_id, notes, created_at'

const InvoicePayment = z.object({
  id: z.string().uuid(),
  payment_date: z.string(),
  amount: z.number().describe('What the payment settled of the invoice, in the currency of the invoice. Not what reached the bank account.'),
  currency: z.string().nullable(),
  exchange_rate: z.number().nullable().describe('SEK per unit of currency, as recorded with the payment.'),
  exchange_rate_difference: z
    .number()
    .nullable()
    .describe('Not recorded on payments from customers, so 0: an exchange difference is on the verifikat of the payment.'),
  journal_entry_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The verifikat of the payment. Null when it has none here, e.g. a payment booked in an earlier system.'),
  transaction_id: z.string().uuid().nullable().describe('The bank transaction it was matched to. Null when it was recorded without one.'),
  notes: z.string().nullable(),
  created_at: z.string(),
})

const EXPAND = defineExpand({
  items: z.array(InvoiceItemSchema).describe('The rows of the invoice, in no set order: sort by sort_order.'),
  payments: z
    .array(InvoicePayment)
    .describe('One row per payment of the invoice, in no set order: sort by payment_date. Empty while nothing is paid.'),
})

// The customer comes with every answer, no expand needed.
const InvoiceWithCustomer = InvoiceDetail.extend({
  customer: CustomerOnInvoice.nullable().describe('The customer card as it is now.'),
  ...EXPAND.response,
})

registerEndpoint({
  operation: 'invoices.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/invoices/:id',
  summary: 'Retrieve a single invoice by id.',
  description:
    'Returns the full invoice record with the customer embedded. Pass ?expand=items for line items, ?expand=payments for payment history, or ?expand=items,payments for both.',
  useWhen:
    'You have an invoice id (from a webhook, the list endpoint, or a customer transaction) and need the full record including amounts, dates, status, and the customer details.',
  doNotUseFor:
    'Listing invoices (use GET /api/v1/companies/{companyId}/invoices). Bookkeeping verifikationer tied to the invoice (use the journal-entries endpoints in a later phase).',
  pitfalls: [
    'Returns 404 if the invoice does not belong to the company in the URL: does not leak existence across companies.',
    'paid_at and remaining_amount can lag behind the latest payment by a few seconds during high-volume reconciliation.',
    'total is the exact invoice total the books carry; amount_to_pay is what the invoice asks the customer for: total after öresavrundning (ore_rounding_amount), minus any ROT/RUT deduction. Reconcile payments against amount_to_pay. remaining_amount is what the books have open, to the öre. What a part-paid invoice still asks for is remaining_amount plus ore_rounding_amount, less any öre a payment has taken already: with 500 paid of 999.75 asked for as 1000, remaining_amount is 499.75 and the PDF, the payment QR and the reminder ask for 500. After a partial credit it is remaining_amount. A credit note carries the credited invoice\'s rounding choice, so a whole credit of an unpaid invoice has the same ore_rounding_amount with the opposite sign; one of a paid invoice gives back what was paid, stated in credited_ore_rounding (null there: the same rounding as the invoice). An issued invoice keeps the rounding it was issued with: a later change of the company setting changes neither field.',
    PAYMENT_REFERENCE_PITFALL,
    INVOICE_REMINDER_PITFALL,
  ],
  example: {
    response: {
      data: {
        id: '0e9c…',
        invoice_number: '2026-0042',
        customer_id: 'a8f1…',
        customer: { id: 'a8f1…', name: 'Acme AB' },
        invoice_date: '2026-05-01',
        due_date: '2026-05-31',
        status: 'sent',
        total: 12500,
        amount_to_pay: 12500,
        ore_rounding_amount: 0,
        remaining_amount: 12500,
        payment_reference: '202600425',
        payment_reference_type: 'ocr',
        reminder_level: 1,
        reminder_sent_at: '2026-06-15T06:00:12Z',
        reminder_count: 1,
        paid_at: null,
        created_at: '2026-05-01T09:14:33Z',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'invoices:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: z.object(EXPAND.query) },
  response: { success: dataEnvelope(InvoiceWithCustomer) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'invoices.get',
  async (request, ctx, params) => {
    const { id } = await params.params

    // Defense in depth: validate the path id is a UUID before touching the
    // database or reflecting it in error details.
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }
    const invoiceId = idParse.data

    const url = new URL(request.url)

    const expandResult = parseExpand(url, EXPAND.keys)
    if (!expandResult.ok) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'expand',
          invalidKeys: expandResult.invalidKeys,
          allowed: expandResult.allowed,
        },
      })
    }
    const expand = expandResult.expand

    const itemsSelect = expand.has('items') ? `, items:invoice_items(${INVOICE_ITEM_COLUMNS})` : ''
    const paymentsSelect = expand.has('payments')
      ? `, payments:invoice_payments(${INVOICE_PAYMENT_COLUMNS})`
      : ''
    const selectClause = `${INVOICE_DETAIL_COLUMNS}, customer:customers(${CUSTOMER_DETAIL_COLUMNS})${itemsSelect}${paymentsSelect}`

    const { data, error } = await ctx.supabase
      .from('invoices')
      .select(selectClause)
      .eq('company_id', ctx.companyId!)
      .eq('id', invoiceId)
      .maybeSingle()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    if (!data) {
      // Generic NOT_FOUND: do not echo the queried id back to the caller.
      ctx.log.warn('invoices.get: not found', { invoiceId, companyId: ctx.companyId })
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'invoice' },
      })
    }

    // Quotes: report the effective decision (expired is derived from
    // valid_until, never stored). Null for every other document type.
    // Overdue is derived the same way (lib/invoices/overdue.ts): a sent
    // invoice past its due date with an open remainder reports 'overdue',
    // as the list endpoint does.
    const row = data as unknown as Record<string, unknown> & {
      quote_status?: string | null
      valid_until?: string | null
    } & OverdueInvoiceInput & AmountToPayRow & PaymentReferenceRow
    // What it asks the customer to pay, the reference its PDF prints
    // (crm#1886) and the reminders sent, from the projection the list and the
    // MCP reads use.
    const [withReminders] = await withInvoiceReadFields(ctx.supabase, ctx.companyId!, [row])
    const buyers = await fetchApiDeductionBuyers(ctx.supabase, ctx.companyId!, { ...row, id: invoiceId })
    return ok(
      {
        ...withReminders,
        ...(buyers ? { deduction_buyers: buyers } : {}),
        status: effectiveInvoiceStatus(row),
        quote_status: effectiveQuoteStatus(row),
      },
      { requestId: ctx.requestId },
    )
  },
)

// ──────────────────────────────────────────────────────────────────
// PATCH: update a DRAFT invoice (metadata fields only)
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'invoices.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/invoices/:id',
  summary: 'Update a draft invoice (metadata fields, optionally replacing line items).',
  description:
    'Partial update for invoices in draft status. Allowed fields: invoice_date, due_date, delivery_date, your_reference, our_reference, notes, default_dimensions (project/cost-centre tags, e.g. {"6":"P001"}; replaces the whole bag), vat_treatment + delivery_country (the per-invoice VAT treatment) and vat_registration_id (a VAT registration in another country), same rules as POST /invoices, deduction_amount (a lower ROT or RUT than the lines give), and an optional items array. When items is present, it fully REPLACES the draft\'s line items and subtotal / VAT / total are recomputed against the invoice\'s existing customer (same validation as POST /invoices); when omitted, items and totals are unchanged, but a draft in a foreign currency gets its exchange rate and *_sek amounts read again for its date. customer_id, currency, and document_type are immutable: replace those by deleting the draft and recreating it. Returns 409 INVOICE_UPDATE_NOT_DRAFT if the invoice is no longer in draft status. Idempotent and dry-runnable.',
  useWhen:
    'You need to correct a typo, push the due date, update a customer reference, or rewrite the line items on a draft you have not sent yet. The invoice number stays null until the first :send action.',
  doNotUseFor:
    'Updating a sent / paid / credited invoice (those are immutable per ML 17 kap; issue a credit note via POST /:id:credit in PR-B-2b). Changing currency or customer: drafts are cheap to delete and recreate.',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'A 409 INVOICE_UPDATE_NOT_DRAFT means the invoice has been sent / paid / credited / cancelled. The DELETE handler on this path uses its own code, INVOICE_DELETE_NOT_DRAFT.',
    'items is a FULL REPLACE (no per-line merge): send the complete new line set, minimum one item. Omitting items keeps the current lines untouched. VAT rates are re-validated against the customer type and totals are recomputed server-side.',
    'items are always built against the invoice\'s EXISTING customer: customer_id cannot change on PATCH.',
    'ROT/RUT lines (sent in items, or the draft\'s own lines rebuilt by a vat_treatment change) keep the personnummer stored on the draft. A draft without one takes the personnummer on the customer card when the customer is an individual and the card holds a valid one, as on POST /invoices; otherwise the update returns 400 INVOICE_CREATE_ROT_RUT_VALIDATION.',
    'deduction_amount sets a lower ROT or RUT than the lines give, as on POST /invoices, with or without items; null goes back to the full deduction. Omitting it keeps the lower amount the draft has, also when items are replaced. New lines that give less than that amount return 400 INVOICE_CREATE_ROT_RUT_VALIDATION: send deduction_amount with them.',
    'vat_treatment and delivery_country are a pair: sending either replaces both (null clears), omitting both keeps the draft\'s. Changing them re-decides the VAT of the lines even without items: the current lines are rebuilt, so a draft whose lines carry 25 % cannot become an export of goods until its lines are 0 % (send items with vat_rate 0 or omitted). A draft that states its own treatment keeps it across edits that do not mention it, and falls back to the customer\'s treatment (the statement cleared) if a later customer change no longer supports it.',
    'vat_registration_id stands on its own: a new vat_treatment keeps the draft\'s registration. Another registration, or null (back to the Swedish number), drops a vat_treatment and delivery_country that are not sent again, because they mean another sale there: send vat_treatment with a new registration. Send items too: the rates on the current lines belong to the number they were written under, so a change without items returns 400 VALIDATION_ERROR (details.field items). Each line gets the new registration\'s accounts.',
    'default_dimensions replaces the entire bag (no per-key merge): read the current value first if you want to add a tag. Send {} to clear all tags. Codes are validated against the dimension registry at :send, not at PATCH time.',
    'When items are replaced, the VAT treatment is decided again from the customer\'s current row (customer_type, vat_number validation, country), so it can differ from the draft\'s stored one: an eu_business whose country is SE gets Swedish VAT, never reverse charge. The 200 may carry meta.warnings about the treatment (same codes as POST /invoices: EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED, EU_BUSINESS_VAT_NUMBER_MISSING, EU_BUSINESS_COUNTRY_IS_SE, SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER, SWEDISH_VAT_TO_EXPORT_CUSTOMER). The update succeeded; the warning says why the rates are what they are.',
  ],
  example: {
    request: { due_date: '2026-07-15', notes: 'Förlängd förfallotid' },
    response: {
      data: {
        id: '0e9c…',
        status: 'draft',
        due_date: '2026-07-15',
        notes: 'Förlängd förfallotid',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  // Drafts only (isEditableInvoiceDraft below, and the update's status
  // guard): invoices:draft, which invoices:write includes.
  scope: 'invoices:draft',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: V1PatchDraftInvoiceSchema },
  response: { success: dataEnvelope(InvoiceDetail) },
})

const INVOICE_PATCH_RESPONSE_COLUMNS = INVOICE_FULL_COLUMNS

export const PATCH = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'invoices.update',
  async (request, ctx, params) => {
    const { id } = await params.params

    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }
    const invoiceId = idParse.data

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    const parsed = V1PatchDraftInvoiceSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    const updateData: Record<string, unknown> = {}
    for (const key of [
      'invoice_date',
      'due_date',
      'delivery_date',
      'your_reference',
      'our_reference',
      'notes',
      'delivery_address',
      'default_dimensions',
      'qr_mode',
      'invoice_design_id',
    ] as const) {
      if (body[key] !== undefined) updateData[key] = body[key]
    }

    const vatOverrideSent =
      body.vat_treatment !== undefined || body.delivery_country !== undefined || body.vat_registration_id !== undefined
    if (
      Object.keys(updateData).length === 0 &&
      body.payment_cash_account_id === undefined &&
      !body.items &&
      body.deduction_amount === undefined &&
      !vatOverrideSent
    ) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'At least one field must be supplied for update.' },
      })
    }

    // Pre-flight: verify the invoice exists in this company AND is still in
    // draft status. We do this for both dry-run and commit so the response
    // is consistent: dry-run that "succeeds" on a non-draft would mislead.
    const { data: current, error: fetchErr } = await ctx.supabase
      .from('invoices')
      .select(INVOICE_PATCH_RESPONSE_COLUMNS)
      .eq('company_id', ctx.companyId!)
      .eq('id', invoiceId)
      .maybeSingle()

    if (fetchErr) {
      return v1ErrorResponse(fetchErr, ctx.log, { requestId: ctx.requestId })
    }
    if (!current) {
      ctx.log.warn('invoices.update: not found', { invoiceId, companyId: ctx.companyId })
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'invoice' },
      })
    }
    if (!(await isCompanyInvoiceDesign(ctx.supabase, ctx.companyId!, body.invoice_design_id))) {
      return v1ErrorResponseFromCode('INVOICE_DESIGN_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    }
    // Payee choice (null = back to the per-currency default): validated
    // against the company's payee accounts for the invoice's own currency.
    if (body.payment_cash_account_id !== undefined) {
      const payeeChoice = await resolveInvoicePayeeChoice(
        ctx.supabase,
        ctx.companyId!,
        (current as { currency: Currency }).currency,
        body.payment_cash_account_id,
      )
      if (!payeeChoice.ok) {
        return v1ErrorResponseFromCode(payeeChoice.code, ctx.log, {
          requestId: ctx.requestId,
          details: payeeChoice.details,
        })
      }
      updateData.payment_cash_account_id = payeeChoice.fields.payment_cash_account_id
      updateData.payment_details = payeeChoice.fields.payment_details
    }

    // Shared predicate with the dashboard PATCH: draft, no verifikat, not a
    // received self-billing document, not a credit-note draft, and for a
    // quote not accepted or declined (a recorded decision must be reopened
    // before the offer itself is edited).
    if (!isEditableInvoiceDraft(current as Parameters<typeof isEditableInvoiceDraft>[0])) {
      return v1ErrorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctx.log, {
        requestId: ctx.requestId,
        details: {
          current_status: (current as { status: string }).status,
          quote_status: (current as { quote_status?: string | null }).quote_status ?? null,
        },
      })
    }

    // ── Items replacement path ────────────────────────────────────────
    // Full replace + recompute via the shared write-builder (the same one
    // POST /invoices and the cookie PATCH route use), built against the
    // invoice's EXISTING customer: customer_id is immutable on PATCH. A new
    // VAT treatment (#2906) takes the same path: it changes what the lines
    // may carry and what the header says, so the current lines are fed back
    // through the builder when the body brings none. So does a new
    // deduction_amount, which is stored on the lines.
    if (body.items || vatOverrideSent || body.deduction_amount !== undefined) {
      const cur = current as Record<string, unknown>

      let itemsInput: InvoiceWriteItemInput[]
      if (body.items) {
        itemsInput = body.items
      } else {
        const { data: itemRows, error: itemsFetchErr } = await ctx.supabase
          .from('invoice_items')
          .select(
            'line_type, description, quantity, unit, unit_price, discount_percent, amount_only, vat_rate, article_id, revenue_account, sales_order_item_id, deduction_type, labor_hours, work_type, housing_designation, apartment_number, brf_org_number, accrual_period_start, accrual_period_end, accrual_balance_account, dimensions',
          )
          .eq('invoice_id', invoiceId)
          .order('sort_order', { ascending: true })
        if (itemsFetchErr) {
          return v1ErrorResponse(itemsFetchErr, ctx.log, { requestId: ctx.requestId })
        }
        itemsInput = (itemRows ?? []) as InvoiceWriteItemInput[]
        if (itemsInput.length === 0) {
          return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
            requestId: ctx.requestId,
            details: { field: 'items', message: 'The draft has no lines: send items in the same request.' },
          })
        }
      }

      // Internal-only columns for the rebuild. Fetched separately so the
      // response/preview projection (INVOICE_PATCH_RESPONSE_COLUMNS) can
      // never leak the encrypted personnummer blob.
      const { data: internal, error: internalErr } = await ctx.supabase
        .from('invoices')
        .select('ore_rounding, deduction_total, deduction_personnummer_encrypted, deduction_personnummer_last4, vat_treatment_override, delivery_country, vat_registration_id')
        .eq('company_id', ctx.companyId!)
        .eq('id', invoiceId)
        .maybeSingle()
      if (internalErr) {
        return v1ErrorResponse(internalErr, ctx.log, { requestId: ctx.requestId })
      }
      if (!internal) {
        return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
          requestId: ctx.requestId,
          details: { resource: 'invoice' },
        })
      }
      const internalCols = internal as {
        ore_rounding: boolean | null
        deduction_total: number | null
        deduction_personnummer_encrypted: string | null
        deduction_personnummer_last4: string | null
        vat_treatment_override: InvoiceVatTreatmentOverride | null
        delivery_country: string | null
        vat_registration_id: string | null
      }
      // The lines' rates and accounts belong to the number they were written
      // under: 0 % because a Dutch buyer owes the VAT is not a VAT-free sale
      // in Sweden. Another number needs its lines sent, never guessed.
      if (
        !body.items &&
        body.vat_registration_id !== undefined &&
        body.vat_registration_id !== internalCols.vat_registration_id
      ) {
        return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: {
            field: 'items',
            message: 'Send items when vat_registration_id changes: the rates on the lines belong to the VAT number they were written under.',
          },
        })
      }

      // Narrow projection: only what the builder reads. personal_number is the
      // ROT/RUT fallback to the customer card and stays on the server, as on
      // POST /invoices. Every column the builder reads is a required key of its customer type, so dropping
      // one from this string no longer compiles: see POST /invoices for how
      // `country` went missing (#2783).
      const { data: customer, error: customerErr } = await ctx.supabase
        .from('customers')
        .select('id, name, customer_type, vat_number, vat_number_validated, country, personal_number, services_supplied_abroad')
        .eq('company_id', ctx.companyId!)
        .eq('id', cur.customer_id as string)
        .maybeSingle()
      if (customerErr) {
        return v1ErrorResponse(customerErr, ctx.log, { requestId: ctx.requestId })
      }
      if (!customer) {
        return v1ErrorResponseFromCode('INVOICE_CUSTOMER_NOT_FOUND', ctx.log, {
          requestId: ctx.requestId,
          details: { resource: 'customer' },
        })
      }

      // ROT/RUT claim info lives per line, not on the header: surface the
      // first deduction line's values as the invoice-level inputs the
      // builder's presence checks expect (per-line values win regardless).
      const firstDeduction = itemsInput.find((item) => item.deduction_type)

      const build = await buildInvoiceWriteData({
        supabase: ctx.supabase,
        companyId: ctx.companyId!,
        // A draft with deduction lines and no stored personnummer takes the
        // one on an individual's customer card, as on POST /invoices.
        customer,
        documentType: ((cur.document_type as string) || 'invoice') as InvoiceDocumentType,
        input: {
          customer_id: cur.customer_id as string,
          invoice_date: (body.invoice_date ?? cur.invoice_date) as string,
          due_date: (body.due_date ?? cur.due_date) as string,
          delivery_date:
            body.delivery_date !== undefined
              ? body.delivery_date
              : (cur.delivery_date as string | null),
          currency: cur.currency as Currency,
          your_reference:
            (body.your_reference !== undefined ? body.your_reference : (cur.your_reference as string | null)) ??
            undefined,
          our_reference:
            (body.our_reference !== undefined ? body.our_reference : (cur.our_reference as string | null)) ??
            undefined,
          notes: (body.notes !== undefined ? body.notes : (cur.notes as string | null)) ?? undefined,
          // Not editable on this surface: fed back so the builder echoes the
          // stored values instead of clearing them. invoice_marking too: a
          // treatment-only PATCH (#2906) rebuilds without the caller sending
          // any header, and the builder writes a concrete null otherwise.
          invoice_marking: (cur.invoice_marking as string | null) ?? undefined,
          payment_link_url: (cur.payment_link_url as string | null) ?? undefined,
          payment_link_auto: (cur.payment_link_auto as boolean | null) ?? undefined,
          ore_rounding: internalCols.ore_rounding ?? undefined,
          deduction_housing_designation: firstDeduction?.housing_designation ?? undefined,
          deduction_apartment_number: firstDeduction?.apartment_number ?? undefined,
          deduction_brf_org_number: firstDeduction?.brf_org_number ?? undefined,
          default_dimensions:
            body.default_dimensions ??
            ((cur.default_dimensions as Record<string, string> | null) ?? {}),
          vat_treatment: body.vat_treatment,
          delivery_country: body.delivery_country,
          vat_registration_id: body.vat_registration_id,
          deduction_amount: body.deduction_amount,
          items: itemsInput,
        },
        // The stored personnummer exists only as ciphertext: a replace that
        // still carries deduction lines keeps the stored value.
        existingPersonnummer: internalCols.deduction_personnummer_encrypted
          ? {
              encrypted: internalCols.deduction_personnummer_encrypted,
              last4: internalCols.deduction_personnummer_last4,
            }
          : null,
        // Buyers who share the deduction are kept the same way.
        existingDeductionBuyers: storedDeductionBuyers(
          await withDeductionBuyers(ctx.supabase, ctx.companyId!, { ...internalCols, id: invoiceId }),
        ),
        // So is an own ROT or RUT amount the body does not mention.
        existingOwnDeduction: await fetchOwnDeduction(ctx.supabase, ctx.companyId!, {
          id: invoiceId,
          deduction_total: internalCols.deduction_total,
        }),
        existingVatOverride: storedVatOverride(internalCols),
      })
      if (!build.ok) {
        if ('dbError' in build) {
          return v1ErrorResponse(build.dbError, ctx.log, { requestId: ctx.requestId })
        }
        // Same snake_case wire mapping as POST /invoices for this code.
        const details =
          build.code === 'INVOICE_CREATE_VAT_RULE_VIOLATION' && build.details
            ? {
                attempted_rate: build.details.attemptedRate,
                allowed_rates: build.details.allowedRates,
                customer_type: build.details.customerType,
              }
            : build.details
        return v1ErrorResponseFromCode(build.code, ctx.log, {
          requestId: ctx.requestId,
          details,
        })
      }
      // The claim took the card's personnummer: logged as the app logs a
      // reveal of one, as on POST /invoices.
      if (build.personnummerFromCustomerCard) {
        logCustomerPersonalNumberReveal(ctx.log, {
          purpose: 'v1_api_rot_rut_fallback',
          customerId: customer.id,
          userId: ctx.userId,
          companyId: ctx.companyId!,
        })
      }

      // Never echo the encrypted personnummer blob in a preview.
      const previewFields = withoutSealedNumbers(build.invoiceFields, build.items)

      // meta.warnings on every return of this branch: the builder's
      // VAT-treatment explanation (#2749, #2558). Non-blocking, absent when
      // there is nothing to say; the dry run carries the same list.
      if (ctx.dryRun) {
        return dryRunPreview(
          { ...current, ...previewFields, ...updateData, items: build.items },
          { requestId: ctx.requestId, log: ctx.log, warnings: build.warnings },
        )
      }

      // Computed fields from the builder; explicitly-sent metadata (incl.
      // nulls that clear a column) wins on top. invoice_number and status
      // stay untouched; the status guard turns a concurrent send into a
      // 0-row update instead of rewriting a now-issued invoice.
      const { data: updatedRow, error: updateErr } = await ctx.supabase
        .from('invoices')
        .update({
          ...build.invoiceFields,
          ...updateData,
          // Not editable here, so not written: a send can have given the draft
          // another link since it was read.
          payment_link_url: undefined,
          updated_at: new Date().toISOString(),
        })
        .eq('company_id', ctx.companyId!)
        .eq('id', invoiceId)
        .eq('status', 'draft')
        // The type the fields above were worked out for: the editor can have changed it since.
        .eq('document_type', build.invoiceFields.document_type)
        .select(INVOICE_PATCH_RESPONSE_COLUMNS)
        .maybeSingle()

      if (updateErr) {
        return v1ErrorResponse(updateErr, ctx.log, { requestId: ctx.requestId })
      }
      if (!updatedRow) {
        return v1ErrorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctx.log, {
          requestId: ctx.requestId,
          details: { reason: 'Invoice transitioned out of draft, or became another type of document, during update.' },
        })
      }

      // Full replace via the shared helper (same delete + reinsert as the
      // cookie route and the update_invoice commit executor).
      const replaced = await replaceInvoiceItems(ctx.supabase, invoiceId, build.items)
      if (!replaced.ok) {
        if (replaced.stage === 'guard') {
          return v1ErrorResponseFromCode(replaced.code, ctx.log, { requestId: ctx.requestId })
        }
        ctx.log.error(`invoice items ${replaced.stage} failed on v1 update`, replaced.error, {
          invoiceId,
          companyId: ctx.companyId,
        })
        return v1ErrorResponseFromCode('INVOICE_CREATE_ITEMS_FAILED', ctx.log, {
          requestId: ctx.requestId,
          details: { stage: replaced.stage, pg_code: replaced.error.code },
        })
      }

      // Refetch with items so the caller sees the replaced line set.
      const { data: complete, error: refetchErr } = await ctx.supabase
        .from('invoices')
        .select(`${INVOICE_PATCH_RESPONSE_COLUMNS}, items:invoice_items(${INVOICE_ITEM_COLUMNS})`)
        .eq('company_id', ctx.companyId!)
        .eq('id', invoiceId)
        .maybeSingle()

      if (refetchErr || !complete) {
        ctx.log.warn('invoice refetch after items update failed; returning header without items', {
          invoiceId,
          pgCode: (refetchErr as { code?: string } | null)?.code,
        })
        const [header] = await withAmountToPay(ctx.supabase, ctx.companyId!, [updatedRow as unknown as AmountToPayRow])
        return ok(header, { requestId: ctx.requestId, warnings: build.warnings })
      }

      const [withItems] = await withAmountToPay(ctx.supabase, ctx.companyId!, [complete as unknown as AmountToPayRow])
      return ok(withItems, { requestId: ctx.requestId, warnings: build.warnings })
    }

    // The builder above reads the rate; this path reads it here. The dates may
    // have moved, and a draft can lack a rate.
    const preview = { ...current, ...updateData } as unknown as DraftRateFields
    const dayMoved = invoiceRateDay(preview) !== invoiceRateDay(current as unknown as DraftRateFields)
    if (ctx.dryRun) {
      await refreshDraftRate(ctx.supabase, ctx.companyId!, preview, { persist: false, dayMoved })
      return dryRunPreview(preview, { requestId: ctx.requestId, log: ctx.log })
    }

    const { data, error } = await ctx.supabase
      .from('invoices')
      .update({ ...updateData, updated_at: new Date().toISOString() })
      .eq('company_id', ctx.companyId!)
      .eq('id', invoiceId)
      .eq('status', 'draft') // Belt + braces: race condition guard.
      .select(INVOICE_PATCH_RESPONSE_COLUMNS)
      .maybeSingle()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }
    if (!data) {
      // Race: the invoice transitioned out of draft between the pre-flight
      // and the update. Treat as the same 409 as the pre-flight check.
      return v1ErrorResponseFromCode('INVOICE_UPDATE_NOT_DRAFT', ctx.log, {
        requestId: ctx.requestId,
        details: { reason: 'Invoice transitioned out of draft during update.' },
      })
    }

    await refreshDraftRate(ctx.supabase, ctx.companyId!, data as unknown as DraftRateFields, { dayMoved })

    // Metadata-only update: no line changed, so no VAT rate to explain.
    const [updated] = await withAmountToPay(ctx.supabase, ctx.companyId!, [data as unknown as AmountToPayRow])
    return ok(updated, { requestId: ctx.requestId })
  },
  { requireIdempotencyKey: true },
)

// ──────────────────────────────────────────────────────────────────
// DELETE: remove a DRAFT invoice (hard delete or makulering)
// ──────────────────────────────────────────────────────────────────

const InvoiceDeleteResult = z.object({
  // Unnumbered draft: hard deleted.
  deleted: z.boolean().optional(),
  // Numbered draft: makulerad; the F-series number is retained.
  cancelled: z.boolean().optional(),
  invoice_number: z.string().optional(),
})

registerEndpoint({
  operation: 'invoices.delete',
  method: 'DELETE',
  path: '/api/v1/companies/:companyId/invoices/:id',
  summary: 'Delete a draft invoice (hard delete if unnumbered, makulering if numbered).',
  description:
    'Removes an invoice in draft status. An unnumbered draft (never finalized: no F-series number was consumed) is hard deleted and responds { deleted: true }; its line items cascade. A numbered draft is makulerad: the row and its number are retained, status flips to cancelled, and the response is { cancelled: true, invoice_number } so the F-series stays gap-free per ML 17 kap 24 and BFNAR 2013:2. Returns 409 INVOICE_DELETE_NOT_DRAFT for any non-draft status: sent / paid / credited invoices are immutable and must be reversed via a credit note. Requires Idempotency-Key; dry-runnable.',
  useWhen:
    'You created a draft by mistake, or want to discard a draft instead of sending it. Check the response shape: deleted means the row is gone, cancelled means it survives as makulerad with its number.',
  doNotUseFor:
    'Withdrawing a sent / paid invoice (issue a credit note via POST /:id/credit). Editing a draft (use PATCH). Cancelling recurring schedules.',
  pitfalls: [
    'Idempotency-Key is mandatory. A repeated DELETE with a fresh key returns 404 for a hard-deleted draft (the row is gone) and 409 INVOICE_DELETE_NOT_DRAFT for a makulerad one (status is now cancelled).',
    '409 INVOICE_DELETE_NOT_DRAFT means the invoice left draft status: it is immutable and can only be reversed via a credit note.',
    '409 INVOICE_CANCEL_RACE means the invoice was finalized or sent concurrently: re-read the invoice before retrying.',
    'The hard-delete path emits an invoice.draft_deleted audit event; the makulering path leaves its trail in the invoice row itself.',
  ],
  example: {
    response: {
      data: { cancelled: true, invoice_number: '2026-0042' },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'invoices:write',
  // 'high', matching the delete_draft_invoice pending-op tier: both outcomes
  // are irreversible (row gone, or the F-series number permanently consumed).
  risk: 'high',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  response: { success: dataEnvelope(InvoiceDeleteResult) },
})

export const DELETE = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'invoices.delete',
  async (_request, ctx, params) => {
    const { id } = await params.params

    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }
    const invoiceId = idParse.data

    // Dry-run: pre-flight the same guards without writing, and report which
    // of the two outcomes the commit would take.
    if (ctx.dryRun) {
      const { data: current, error: fetchErr } = await ctx.supabase
        .from('invoices')
        .select('id, status, invoice_number')
        .eq('company_id', ctx.companyId!)
        .eq('id', invoiceId)
        .maybeSingle()

      if (fetchErr) {
        return v1ErrorResponse(fetchErr, ctx.log, { requestId: ctx.requestId })
      }
      if (!current) {
        ctx.log.warn('invoices.delete: not found', { invoiceId, companyId: ctx.companyId })
        return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
          requestId: ctx.requestId,
          details: { resource: 'invoice' },
        })
      }
      if (current.status !== 'draft') {
        return v1ErrorResponseFromCode('INVOICE_DELETE_NOT_DRAFT', ctx.log, {
          requestId: ctx.requestId,
          status: 409,
          details: { current_status: current.status },
        })
      }
      return dryRunPreview(
        current.invoice_number
          ? { cancelled: true, invoice_number: current.invoice_number }
          : { deleted: true },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    const result = await deleteDraftInvoice({
      supabase: ctx.supabase,
      companyId: ctx.companyId!,
      // Explicit actor: the service-role client nulls auth.uid(), so the
      // audit event's userId must come from the API-key context.
      userId: ctx.userId,
      invoiceId,
      log: ctx.log,
    })

    if (!result.ok) {
      switch (result.code) {
        case 'INVOICE_NOT_FOUND':
          // Generic NOT_FOUND: same shape as GET, no existence leak.
          ctx.log.warn('invoices.delete: not found', { invoiceId, companyId: ctx.companyId })
          return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
            requestId: ctx.requestId,
            details: { resource: 'invoice' },
          })
        case 'INVOICE_DELETE_NOT_DRAFT':
          // Registry maps this code to 400 for the cookie route; on v1 a
          // state-machine refusal is a conflict, aligned with
          // INVOICE_UPDATE_NOT_DRAFT.
          return v1ErrorResponseFromCode('INVOICE_DELETE_NOT_DRAFT', ctx.log, {
            requestId: ctx.requestId,
            status: 409,
            details: { current_status: result.currentStatus },
          })
        case 'INVOICE_CANCEL_RACE':
          return v1ErrorResponseFromCode('INVOICE_CANCEL_RACE', ctx.log, {
            requestId: ctx.requestId,
          })
        case 'INVOICE_DELETE_FAILED':
          return v1ErrorResponseFromCode('INVOICE_DELETE_FAILED', ctx.log, {
            requestId: ctx.requestId,
            details: { pg_code: result.cause.code },
          })
      }
    }

    if (result.outcome === 'deleted') {
      return ok({ deleted: true }, { requestId: ctx.requestId })
    }
    return ok({ cancelled: true, invoice_number: result.invoiceNumber }, { requestId: ctx.requestId })
  },
  { requireIdempotencyKey: true },
)
