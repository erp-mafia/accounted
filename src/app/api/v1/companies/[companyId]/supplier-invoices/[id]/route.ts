/**
 * /api/v1/companies/{companyId}/supplier-invoices/{id}: detail + update.
 *
 * GET   : full record. ?expand=supplier,items,payments embeds related rows,
 *         ?expand=reading what was read from its document.
 * PATCH : partial update. Only allowed on `registered` status (mirrors the
 *         dashboard: an approved/paid SI is effectively immutable from the
 *         caller's perspective; for those, use the action verbs or :credit).
 *         Idempotent (mandatory Idempotency-Key). Dry-runnable.
 *
 * DELETE: only an unbooked, unpaid invoice (operation supplier-invoices.delete,
 *         rules in lib/supplier-invoices/manage.ts, shared with the dashboard).
 *         A booked invoice is withdrawn via :credit, which keeps both the
 *         original AND the credit note in the audit trail per BFL 5 kap 5 §
 *         (corrections via reversing entries).
 */

import { z } from 'zod'
import { ok, type ResponseWarning } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { defineExpand, parseExpand } from '@/lib/api/v1/expand'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { UpdateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { loadDocumentReading, type ReadingSupplierInvoice } from '@/lib/documents/reading/load'
import { wasRead } from '@/lib/documents/reading/resolve'
import { DocumentReadingSchema } from '@/lib/documents/reading/schema'
import type { DocumentReading } from '@/lib/documents/reading/types'
import { peppolReader } from '@/lib/invoices/peppol-reading'
import { SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS } from '@/types'
import { v1OperationHandler, v1OutcomeResponse } from '@/lib/operations/v1'
import type { OperationWarning } from '@/lib/operations/types'
import { supplierInvoicesDelete } from '@/lib/operations/supplier-invoice-actions'
import {
  SUPPLIER_INVOICE_ITEM_RECORD_COLUMNS,
  SupplierInvoiceItemRecordSchema,
} from '@/lib/supplier-invoices/item-record'
import { updateSupplierInvoiceHeader } from '@/lib/supplier-invoices/update-header'
import { REGISTRATION_PURCHASES } from '@/lib/bookkeeping/registration-purchases'

// V1-only strict variant. The shared `UpdateSupplierInvoiceSchema` is also
// consumed by the dashboard, where unknown keys are silently stripped, fine
// for a UI that controls its own payload. The public API treats unknown keys
// as a contract violation: if a future schema iteration ever adds a
// protected field (status, company_id, user_id), `.strict()` makes the
// mass-assignment vector structurally impossible regardless of whether the
// downstream allowlist iteration catches it.
const V1PatchSupplierInvoiceSchema = UpdateSupplierInvoiceSchema.strict()

const SI_DETAIL_COLUMNS =
  'id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, received_date, delivery_date, status, currency, exchange_rate, exchange_rate_date, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, vat_treatment, reverse_charge, reverse_charge_kind, vat_registration_id, registration_purchase, payment_reference, paid_at, paid_amount, remaining_amount, is_credit_note, credited_invoice_id, is_self_billed, self_billing_number, self_billing_agreement_ref, registration_journal_entry_id, payment_journal_entry_id, transaction_id, document_id, notes, default_dimensions, reversed_at, approved_at, bank_entered_at, auto_debit, created_at, updated_at'

const SI_PAYMENT_COLUMNS =
  'id, payment_date, amount, currency, exchange_rate, exchange_rate_difference, journal_entry_id, transaction_id, notes, created_at'

const SupplierInvoicePayment = z.object({
  id: z.string().uuid(),
  payment_date: z.string(),
  amount: z.number().describe('What the payment settled of the invoice, in the currency of the invoice. Not what left the bank account.'),
  currency: z.string(),
  exchange_rate: z
    .number()
    .nullable()
    .describe('SEK per unit of currency, when it was recorded with the payment. Often null, also on a foreign payment.'),
  exchange_rate_difference: z
    .number()
    .nullable()
    .describe(
      'SEK recorded as exchange difference: a gain above 0, a loss below 0. It can be 0 although the verifikat of the payment has one.',
    ),
  journal_entry_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The verifikat of the payment. Null when it has none here, e.g. a payment booked in an earlier system.'),
  transaction_id: z.string().uuid().nullable().describe('The bank transaction it was matched to. Null when it was recorded without one.'),
  notes: z.string().nullable(),
  created_at: z.string(),
})

const SUPPLIER_DETAIL_COLUMNS_EXPAND =
  'id, name, supplier_type, email, org_number, vat_number, default_payment_terms, default_currency, bankgiro, plusgiro, iban, bic, default_expense_account, archived_at'

const SupplierOnInvoice = z.object({
  id: z.string().uuid(),
  name: z.string(),
  supplier_type: z.string().describe('swedish_business, eu_business or non_eu_business.'),
  email: z.string().nullable(),
  org_number: z.string().nullable(),
  vat_number: z.string().nullable(),
  default_payment_terms: z.number().int().nullable().describe('Days.'),
  default_currency: z.string(),
  bankgiro: z.string().nullable(),
  plusgiro: z.string().nullable(),
  iban: z.string().nullable(),
  bic: z.string().nullable(),
  default_expense_account: z.string().nullable(),
  archived_at: z.string().nullable().describe('Null while the supplier is active.'),
})

const SupplierInvoiceDetail = z.object({
  id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  arrival_number: z.number().int(),
  // NULL when the supplier's invoice carries no number (never a stand-in).
  supplier_invoice_number: z.string().nullable(),
  invoice_date: z.string(),
  due_date: z.string(),
  received_date: z.string(),
  delivery_date: z.string().nullable(),
  status: z.string(),
  currency: z.string(),
  exchange_rate: z.number().nullable(),
  exchange_rate_date: z.string().nullable(),
  subtotal: z.number(),
  subtotal_sek: z.number().nullable(),
  vat_amount: z.number(),
  vat_amount_sek: z.number().nullable(),
  total: z.number(),
  total_sek: z.number().nullable(),
  vat_treatment: z.string(),
  reverse_charge: z.boolean(),
  // Under reverse charge from an EU supplier: eu_goods (ruta 20) or
  // eu_services (ruta 21); null books services.
  reverse_charge_kind: z.enum(SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS).nullable(),
  // The VAT registration in another country the purchase is reported under and
  // its kind there: vat_treatment is then foreign_registration, and the lines
  // carry the VAT accounts used (vat_account, self_assessed_vat_account).
  vat_registration_id: z.string().uuid().nullable(),
  registration_purchase: z.enum(REGISTRATION_PURCHASES).nullable(),
  payment_reference: z.string().nullable(),
  paid_at: z.string().nullable(),
  paid_amount: z.number(),
  remaining_amount: z.number(),
  is_credit_note: z.boolean(),
  credited_invoice_id: z.string().uuid().nullable(),
  // A self-billing invoice we issued in the supplier's name (crm#1367): its
  // supplier_invoice_number is ours, from the series (self_billing_number).
  is_self_billed: z.boolean(),
  self_billing_number: z.number().int().nullable(),
  self_billing_agreement_ref: z.string().nullable(),
  registration_journal_entry_id: z.string().uuid().nullable(),
  payment_journal_entry_id: z.string().uuid().nullable(),
  transaction_id: z.string().uuid().nullable(),
  // The invoice's own file (GET /documents/{id}); null when none is attached
  // to the invoice itself, e.g. one imported or registered without a file.
  document_id: z.string().uuid().nullable(),
  notes: z.string().nullable(),
  default_dimensions: z.record(z.string(), z.string()),
  reversed_at: z.string().nullable(),
  // Attest time: an attested invoice past its due date reads 'overdue', like
  // one nobody attested, so the status alone cannot tell (crm#1229).
  approved_at: z.string().nullable(),
  // "Inlagd i banken": paid by hand at the bank, money not landed yet.
  // Cleared when a payment lands; books nothing.
  bank_entered_at: z.string().nullable(),
  // "Dras automatiskt": the supplier takes the payment itself (autogiro, a
  // card or account debit), so the invoice is left out of to-pay lists and
  // payments until the debit is matched. Books nothing.
  auto_debit: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
})

const EXPAND = defineExpand({
  supplier: SupplierOnInvoice.describe(
    'The supplier card as it is now, without address and notes: GET /suppliers/{id} has all of it.',
  ),
  items: z
    .array(SupplierInvoiceItemRecordSchema)
    .describe(
      'The rows of the invoice, in no set order: sort by sort_order. An invoice registered from a read document usually has one row per VAT rate, not one per line of the document.',
    ),
  payments: z
    .array(SupplierInvoicePayment)
    .describe('One row per payment of the invoice, in no set order: sort by payment_date. Empty while nothing is paid.'),
  reading: DocumentReadingSchema.nullable().describe(
    'What was read from the document of the invoice, in the shape of GET /inbox-items/{id}?include=reading: every field with its source, your order number among them when the document has it, and on an e-invoice every line the supplier sent, with its article numbers. An e-invoice that got an inbox item of its own, beside the item of the mailed PDF, is read here all the same. Null when nothing was read, with READING_NOT_FOUND in meta.warnings when the invoice has a document, and when meta.partial_expansions names reading: then it could not be read just now. Takes the scope documents:read as well.',
  ),
})

/** The invoice has a document, and nothing that was read from it is this invoice's. */
const READING_NOT_FOUND_WARNING = {
  code: 'READING_NOT_FOUND',
  message_sv: 'Fakturan har ett underlag, men ingen läsning av det hittades. Det säger inget om vad leverantören skickade.',
  message_en: 'The invoice has a document, but no reading of it was found. This says nothing about what the supplier sent.',
  remediation: { description: 'Read the document itself: GET /documents/{id}/download with details.document_id.' },
}

registerEndpoint({
  operation: 'supplier-invoices.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/supplier-invoices/:id',
  summary: 'Retrieve a single supplier invoice by id.',
  description:
    'Returns the full supplier-invoice record. Pass ?expand=supplier,items,payments to embed the related rows in the same response, and ?expand=reading for what was read from its document.',
  useWhen:
    'You need the full record before approving, paying, or crediting it, for audit trail / reconciliation, or to match it to a purchase (?expand=reading).',
  doNotUseFor:
    'Listing supplier invoices (use the list endpoint). Customer-invoice lookups (different resource).',
  pitfalls: [
    'Credit notes return is_credit_note=true and a credited_invoice_id pointing at the original.',
    'A self-billing invoice (is_self_billed=true) is one the company issued in the supplier\'s name: supplier_invoice_number is the company\'s own series number and the document is GET .../self-billing-pdf.',
    'registration_journal_entry_id and payment_journal_entry_id let you trace the SI to its bokföring rows; they are null when no JE has been posted (e.g. on a kontantmetoden SI before payment).',
    'status does not say whether an invoice is attested (an attested invoice past its due date is overdue): read approved_at, which kontantmetoden companies leave null (no attest step there). bank_entered_at is set while a payment entered at the bank by hand has not landed; it clears itself when a payment is recorded on the invoice.',
    'vat_registration_id set: the purchase is reported under the company\'s VAT registration in another country (GET /vat/registrations), registration_purchase says how, and the VAT is on that registration\'s accounts (items[].vat_account, items[].self_assessed_vat_account). It is not in the Swedish momsdeklaration.',
    'auto_debit true: the supplier takes the payment itself (autogiro, a card or account debit). The invoice is left out of to-pay lists and payments and is settled when the debit is matched to its bank or card row. Set it with PATCH.',
    'Each row of ?expand=items has its amount without VAT in line_total (what amount is when you create the invoice) and vat_rate as a fraction: 0.25 is 25 %. Its id is the itemId of PATCH /supplier-invoices/{id}/items/{itemId}.',
    'Match an invoice to a purchase on ?expand=reading, not on items: items are the rows that are booked, often one per VAT rate. reading.fields.purchase_order_reference is your order number and, on an e-invoice, reading.fields.invoice_lines has each line with its quantity and article numbers. The lines read from a PDF or a photo are in extracted_data.lineItems of GET /inbox-items/{reading.inbox_item_id}: inbox_item_id is null when the document never came through the inbox, and then only the document has its lines. A field nothing was read for is left out: suppliers often send no order number.',
    'reading null with READING_NOT_FOUND in meta.warnings: the invoice has a document, but no reading of it was found. It does not mean that the supplier sent no order number or article numbers: read the document itself (GET /documents/{id}/download).',
    'In a line of the reading item_net_price is the price of item_price_base_quantity units, not always of one, and invoice_line_net_amount is after the discounts and charges of the line: take the amount as it is, not quantity times price.',
    '?expand=reading needs the scope documents:read besides suppliers:read, as the document itself does: 403 INSUFFICIENT_SCOPE without it.',
  ],
  example: {
    response: {
      data: {
        id: '0e9c…',
        supplier_id: 'a8f1…',
        arrival_number: 42,
        supplier_invoice_number: '2026-1234',
        status: 'registered',
        currency: 'SEK',
        subtotal: 1000,
        vat_amount: 250,
        total: 1250,
        remaining_amount: 1250,
        is_credit_note: false,
        // With ?expand=items, shortened.
        items: [
          {
            id: '7b20…',
            sort_order: 0,
            description: 'Kontorsmaterial',
            quantity: 1,
            unit: 'st',
            unit_price: 1000,
            line_total: 1000,
            vat_rate: 0.25,
            vat_amount: 250,
          },
        ],
        // With ?expand=reading, shortened: the two articles behind that row.
        reading: {
          document_id: '4f1c…',
          fields: {
            purchase_order_reference: { value: 'PO-1042', source: 'xml', evidence: 'exakt' },
            invoice_lines: {
              value: [
                {
                  item_name: 'Kopieringspapper A4',
                  invoiced_quantity: 10,
                  item_net_price: 60,
                  invoice_line_net_amount: 600,
                  item_sellers_identifier: 'KP-A4',
                },
                {
                  item_name: 'Bläckpenna',
                  invoiced_quantity: 40,
                  item_net_price: 10,
                  invoice_line_net_amount: 400,
                  item_sellers_identifier: 'BP-10',
                },
              ],
              source: 'xml',
              evidence: 'exakt',
            },
          },
        },
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'suppliers:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: z.object(EXPAND.query) },
  response: { success: dataEnvelope(SupplierInvoiceDetail.extend(EXPAND.response)) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'supplier-invoices.get',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Supplier-invoice id must be a UUID.' },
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
    // The reading is the document's content, so it takes the scope the
    // document takes at its own doors.
    if (expand.has('reading') && !scopeSatisfied(ctx.scopes, 'documents:read')) {
      return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'expand',
          required_scope: 'documents:read',
          granted_scopes: ctx.scopes,
          message: '?expand=reading answers what the document says: it needs documents:read as well.',
        },
      })
    }

    const parts: string[] = [SI_DETAIL_COLUMNS]
    if (expand.has('supplier')) parts.push(`supplier:suppliers(${SUPPLIER_DETAIL_COLUMNS_EXPAND})`)
    if (expand.has('items')) parts.push(`items:supplier_invoice_items(${SUPPLIER_INVOICE_ITEM_RECORD_COLUMNS})`)
    if (expand.has('payments')) parts.push(`payments:supplier_invoice_payments(${SI_PAYMENT_COLUMNS})`)
    const selectClause = parts.join(', ')

    const { data, error } = await ctx.supabase
      .from('supplier_invoices')
      .select(selectClause)
      .eq('company_id', ctx.companyId!)
      .eq('id', invoiceId)
      .maybeSingle()

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }
    if (!data) {
      ctx.log.warn('supplier-invoices.get: not found', { invoiceId, companyId: ctx.companyId })
      return v1ErrorResponseFromCode('SI_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
    }
    if (!expand.has('reading')) return ok(data, { requestId: ctx.requestId })

    const invoice = data as unknown as ReadingSupplierInvoice
    let reading: DocumentReading | null = null
    let warnings: ResponseWarning[] | undefined
    let partialExpansions: string[] | undefined
    try {
      const read = await loadDocumentReading(ctx.supabase, ctx.companyId!, { supplierInvoice: invoice }, peppolReader, { joinedEInvoice: true })
      const documentId = invoice.document_id ?? read.document_id
      if (wasRead(read)) reading = read
      // Never a reading of nothing: it would say that the supplier sent nothing.
      else if (documentId) warnings = [{ ...READING_NOT_FOUND_WARNING, details: { document_id: documentId } }]
    } catch (err) {
      // The invoice is still answered, as the other reads answer theirs when an embed fails.
      ctx.log.warn('supplier-invoices.get: the reading could not be read', {
        invoiceId,
        errMsg: err instanceof Error ? err.message : String(err),
      })
      partialExpansions = ['reading']
    }
    return ok({ ...invoice, reading }, { requestId: ctx.requestId, warnings, partialExpansions })
  },
)

// ──────────────────────────────────────────────────────────────────
// PATCH: partial update (registered-only)
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'supplier-invoices.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/supplier-invoices/:id',
  summary: 'Update a registered supplier invoice.',
  description:
    'Patches a supplier invoice with the supplied fields. Only allowed on `registered` status: once approved, paid, or credited, the record is effectively immutable from the API\'s perspective. The one exception is a patch of auto_debit alone ("Dras automatiskt"), taken on any unpaid invoice (registered, approved or overdue), as in the app. Idempotent (mandatory Idempotency-Key). Dry-runnable.',
  useWhen:
    'You need to adjust due_date, or attach a payment reference / notes to a registered SI before approval, or attach the underlag of an SI that has none (document_id, e.g. an inbox item\'s document), or mark an unpaid SI as taken by the supplier itself by autogiro or an account or card debit (auto_debit: true), so it leaves to-pay lists and payments until the debit is matched. Use dry-run to confirm the merged state first.',
  doNotUseFor:
    'Editing line items (immutable: credit the SI and register a new one). Changing status (use action verbs). Approved/paid/credited SIs (returns 400 SI_NOT_DRAFT), except auto_debit alone on one that is registered, approved or overdue. invoice_date / supplier_invoice_number on an SI that already has a registration verifikat (returns 400 SI_EDIT_VERIFIKAT_LOCKED).',
  pitfalls: [
    'Returns 400 SI_NOT_DRAFT when current status !== "registered", unless the patch is auto_debit alone. auto_debit alone on any status but registered, approved or overdue (partially paid, paid, credited, reversed) returns 400 SI_EDIT_INVALID_STATUS.',
    'auto_debit: true is refused on a credit note (409 SI_AUTO_DEBIT_CREDIT_NOTE) and while a payment file or a bank payment carries the SI (409 SI_AUTO_DEBIT_PAYMENT_UNDER_WAY, details.reason payment_file or bank_payment): it would then be paid twice. Neither refusal applies to false or to the stored value. Changing auto_debit needs suppliers:write (403 INSUFFICIENT_SCOPE for a register-only key). auto_debit books nothing and records no payment.',
    'invoice_date and supplier_invoice_number are on the posted registration verifikat (entry_date and description). Once registration_journal_entry_id is set, patching them returns 400 SI_EDIT_VERIFIKAT_LOCKED: correct the entry via a rättelse (gnubok_correct_entry) or credit the SI and re-register. Resending the unchanged value is accepted.',
    'An SI under a VAT registration in another country (vat_registration_id) keeps an invoice_date and delivery_date the registration covers: 400 SI_VAT_REGISTRATION_NOT_ACTIVE.',
    'Patching a field never re-posts the registration JE.',
    'document_id attaches the underlag of an SI whose document_id is null (registered or moved in without its file): the document_id of an open inbox item. The inbox item leaves the inbox, and the document goes on the SI\'s verifikat once one is posted (at once in an open period). An SI that has a document answers 409 SI_UNDERLAG_ALREADY_ATTACHED (it is never replaced); a document on a verifikat, another SI or a bank row, a superseded version or one no open inbox item carries answers 409 SI_UNDERLAG_NOT_AVAILABLE with details.reason; an unknown id 404 SI_UNDERLAG_NOT_FOUND.',
    'A new due_date does not move an open bank payment of the invoice (Betala via banken): the order keeps its requested_execution_date. When that day is not the new due date, meta.warnings carries SI_PAYMENT_DAY_NOT_MOVED with payment_order_id and requested_execution_date, on the dry run too; to pay on the new date, cancel the order (POST /payment-orders/{id}/cancel) and make a new payment. SI_BANK_PAYMENT_CHECK_FAILED when the orders could not be read. The due date changes either way.',
  ],
  example: {
    request: { payment_reference: 'OCR-1234567890' },
    response: {
      data: { id: '0e9c…', payment_reference: 'OCR-1234567890' },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  // suppliers:register (included in suppliers:write) edits only an invoice
  // that posted nothing and nobody approved (checked in the handler).
  scope: 'suppliers:register',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: V1PatchSupplierInvoiceSchema },
  response: { success: dataEnvelope(SupplierInvoiceDetail) },
})

export const PATCH = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'supplier-invoices.update',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Supplier-invoice id must be a UUID.' },
      })
    }
    const invoiceId = idParse.data

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    const parsed = V1PatchSupplierInvoiceSchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    // The header fields this endpoint writes.
    const { supplier_invoice_number, invoice_date, due_date, delivery_date, payment_reference, notes, document_id, auto_debit } =
      body
    const updateData = {
      supplier_invoice_number,
      invoice_date,
      due_date,
      delivery_date,
      payment_reference,
      notes,
      document_id,
      auto_debit,
    }
    // "Dras automatiskt" alone is taken on any unpaid invoice, as the app's
    // checkbox is: it moves nothing an attest or a verifikat rests on.
    const autoDebitOnly =
      auto_debit !== undefined &&
      Object.entries(updateData).every(([key, value]) => key === 'auto_debit' || value === undefined)

    // The rules (unsettled only, self-billing identity, the fields a posted
    // registration verifikat carries, where "dras automatiskt" may be turned
    // on, the compare-and-swap write) live in
    // lib/supplier-invoices/update-header.ts, shared with the dashboard and
    // the MCP tool. This door is narrower on two points, asked of the stored
    // row before those rules: it takes only a registered invoice (unless the
    // patch is auto_debit alone), and it leaves the status label to the daily
    // check.
    const outcome = await updateSupplierInvoiceHeader(
      { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
      invoiceId,
      updateData,
      {
        dryRun: ctx.dryRun,
        columns: SI_DETAIL_COLUMNS,
        keepStatus: true,
        doorGate: (existing) => {
          if (existing.status !== 'registered' && !autoDebitOnly) {
            return { ok: false, code: 'SI_NOT_DRAFT', details: { current_status: existing.status } }
          }
          // A register-only key (suppliers:register, crm#1548) edits what it
          // could have registered: no verifikat, not approved or bank-entered,
          // not a självfaktura. Anything further on needs suppliers:write.
          if (
            !scopeSatisfied(ctx.scopes, 'suppliers:write') &&
            (existing.registration_journal_entry_id ||
              existing.approved_at ||
              existing.bank_entered_at ||
              existing.is_self_billed)
          ) {
            return {
              ok: false,
              code: 'INSUFFICIENT_SCOPE',
              details: {
                required_scope: 'suppliers:write',
                granted_scopes: ctx.scopes,
                message:
                  'This supplier invoice has a verifikat, is approved or bank-entered, or is a self-billing invoice: editing it needs suppliers:write.',
              },
            }
          }
          // The mark decides whether the invoice is paid by us at all, so
          // changing it is suppliers:write's, as on the supplier card: a
          // register-only key never pays. Sending the stored value is no change.
          if (
            !scopeSatisfied(ctx.scopes, 'suppliers:write') &&
            auto_debit !== undefined &&
            auto_debit !== (existing.auto_debit ?? false)
          ) {
            return {
              ok: false,
              code: 'INSUFFICIENT_SCOPE',
              details: {
                required_scope: 'suppliers:write',
                granted_scopes: ctx.scopes,
                message: 'Changing auto_debit decides whether the invoice is paid: it needs suppliers:write.',
              },
            }
          }
          return null
        },
      },
    )

    // The public contract of this endpoint, kept: a dry run answers the merged
    // record alone, with its warnings in meta.warnings as the write answers
    // them, and a lost race reads as "no longer registered".
    if (outcome.ok && outcome.dryRun) {
      const { changes: _changes, warnings, ...merged } = outcome.preview
      return dryRunPreview(merged, {
        requestId: ctx.requestId,
        log: ctx.log,
        warnings: warnings as OperationWarning[] | undefined,
      })
    }
    if (!outcome.ok && outcome.code === 'SI_EDIT_CONFLICT') {
      return v1ErrorResponseFromCode('SI_NOT_DRAFT', ctx.log, {
        requestId: ctx.requestId,
        details: { reason: 'race' },
      })
    }
    return v1OutcomeResponse(outcome, ctx)
  },
  { requireIdempotencyKey: true },
)

export const DELETE = v1OperationHandler(supplierInvoicesDelete)
