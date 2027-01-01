/**
 * /api/v1/companies/{companyId}/invoices: list + create invoice endpoints.
 *
 * GET: list with filters (status, customer_id, document_type, currency,
 *        invoice_date range). Cursor pagination on (created_at DESC, id ASC).
 * POST: create draft invoice. Idempotent (mandatory Idempotency-Key).
 *        Dry-runnable (?dry_run=true returns the validated would-be
 *        invoice + items with computed VAT totals; no DB writes).
 *        Lifecycle: drafts have invoice_number=null until the :send action
 *        verb (PR-B-2b) triggers F-series allocation atomically. Delivery
 *        notes get a number on create from a separate D-series sequence.
 *        Rationale (ML 17 kap 24§ p.2): the löpnummer series must be
 *        unbroken AND cover only issued invoices: consuming numbers for
 *        drafts that get abandoned creates legal gaps.
 */

import { z } from 'zod'
import { created, paginated } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import {
  applyListPage,
  nextListCursor,
  PaginationQueryShape,
  parsePaginationParams,
  parseUpdatedSince,
  UpdatedSinceQueryShape,
} from '@/lib/api/v1/pagination'
import { defineExpand, parseExpand } from '@/lib/api/v1/expand'
import { registerEndpoint, listEnvelope, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1, type ApiV1Context } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1InvoicerRouteRefusal, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { CreateInvoiceSchema, SelfBilledExternalInvoiceNumberSchema } from '@/lib/api/schemas'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { roleAllowsApiInput } from '@/lib/auth/invoicer-role'
import {
  DeductionBuyersResponse,
  INVOICE_FULL_COLUMNS,
  INVOICE_ITEM_FULL_COLUMNS,
  InvoiceItemSchema,
} from '@/lib/api/v1/invoice-columns'
import { buildInvoiceWriteData } from '@/lib/invoices/build-invoice-write'
import { apiDeductionBuyers, withoutSealedNumbers } from '@/lib/invoices/deduction-buyers-stored'
import { yourReferenceForNewInvoice } from '@/lib/customers/invoice-reference'
import { logCustomerPersonalNumberReveal } from '@/lib/customers/protect-personal-number'
import { invoiceMarkingForNewInvoice } from '@/lib/customers/invoice-marking'
import { resolveInvoicePayeeChoice } from '@/lib/invoices/invoice-payee'
import { withAmountToPay, type AmountToPayRow } from '@/lib/invoices/amount-to-pay-fields'
import { PAYMENT_REFERENCE_PITFALL } from '@/lib/invoices/payment-reference-fields'
import { INVOICE_REMINDER_PITFALL } from '@/lib/invoices/reminder-fields'
import { withInvoiceReadFields } from '@/lib/invoices/read-fields'
import { effectiveQuoteStatus } from '@/lib/invoices/quote-status'
import { effectiveInvoiceStatus, filterInvoicesByReportedStatus } from '@/lib/invoices/overdue'
import {
  resolveSelfBilledSaleDraft,
  createSelfBilledSaleInvoice,
  type SelfBilledSaleInput,
  type SelfBilledSaleFailure,
} from '@/lib/invoices/self-billed-sale'
import { eventBus } from '@/lib/events'
import {
  fetchInvoiceRegisterCoverage,
  NO_INVOICE_REGISTER_COVERAGE,
} from '@/lib/reports/invoice-register-coverage'
import type { Invoice, InvoiceDocumentType } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { ISO_DATE_MESSAGE, ISO_DATE_RE } from '@/lib/invariants/iso-date'

// Map a self-billed-sale service failure onto the v1 invoice error envelope.
function selfBilledFailureResponse(failure: SelfBilledSaleFailure, ctx: ApiV1Context) {
  const base = { requestId: ctx.requestId }
  switch (failure.code) {
    case 'customer_not_found':
      return v1ErrorResponseFromCode('INVOICE_CUSTOMER_NOT_FOUND', ctx.log, { ...base, details: { resource: 'customer' } })
    case 'vat_rule_violation':
      return v1ErrorResponseFromCode('INVOICE_CREATE_VAT_RULE_VIOLATION', ctx.log, {
        ...base,
        details: {
          attempted_rate: failure.attemptedRate,
          allowed_rates: failure.allowedRates,
          customer_type: failure.customerType,
        },
      })
    case 'fx_rate_unavailable':
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        ...base,
        details: {
          field: 'currency',
          currency: failure.currency,
          invoice_date: failure.invoiceDate,
          message: `Ingen växelkurs för ${failure.currency} på fakturadatumet (${failure.invoiceDate}). Försök igen senare.`,
        },
      })
    case 'no_fiscal_period':
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        ...base,
        details: { field: 'invoice_date', message: 'Ingen öppen bokföringsperiod för fakturadatumet.' },
      })
    case 'duplicate':
      return v1ErrorResponseFromCode('SELF_BILLED_INVOICE_DUPLICATE', ctx.log, base)
    case 'review_changed':
      return v1ErrorResponseFromCode('SELF_BILLED_INVOICE_REVIEW_CHANGED', ctx.log, base)
    case 'kept_unread':
      return v1ErrorResponseFromCode('SELF_BILLED_INVOICE_KEPT_UNREAD', ctx.log, { ...base, details: { invoice_id: failure.invoiceId } })
    case 'insert_failed':
      return v1ErrorResponseFromCode('INVOICE_CREATE_INSERT_FAILED', ctx.log, {
        ...base,
        details: { stage: failure.stage, pg_code: failure.pgCode },
      })
    case 'items_failed':
      return v1ErrorResponseFromCode('INVOICE_CREATE_ITEMS_FAILED', ctx.log, { ...base, details: { pg_code: failure.pgCode } })
    case 'vat_breakdown_mismatch':
      // The service works in fractions; the caller sent percent rates.
      return v1ErrorResponseFromCode('VAT_BREAKDOWN_MISMATCH', ctx.log, {
        ...base,
        details: { ...failure.details, rate: Math.round(failure.details.rate * 100) },
      })
  }
}

const InvoiceStatus = z.enum([
  'draft',
  'sent',
  'paid',
  'partially_paid',
  'overdue',
  'cancelled',
  'credited',
  'written_off',
])

const InvoiceDocumentType = z.enum(['invoice', 'proforma', 'delivery_note', 'quote'])

const InvoiceSummary = z.object({
  id: z.string().uuid(),
  invoice_number: z.string().nullable(),
  // Self-billed sales (is_self_billed) carry the customer's number here;
  // invoice_number stays null on them by design.
  external_invoice_number: z.string().nullable(),
  is_self_billed: z.boolean(),
  customer_id: z.string().uuid(),
  customer_name: z.string(),
  invoice_date: z.string(),
  due_date: z.string(),
  status: InvoiceStatus,
  document_type: InvoiceDocumentType,
  // Quotes only (null otherwise): expiry date and the effective decision.
  // "expired" is derived from valid_until, never stored.
  valid_until: z.string().nullable(),
  quote_status: z.enum(['open', 'accepted', 'declined', 'expired']).nullable(),
  currency: z.string(),
  subtotal: z.number(),
  vat_amount: z.number(),
  total: z.number(),
  // What the invoice asks for after öresavrundning and any ROT/RUT deduction
  // (crm#1487); fixed once the invoice is issued.
  amount_to_pay: z.number(),
  ore_rounding_amount: z.number(),
  remaining_amount: z.number(),
  // The reference the invoice asks the payer to quote, as its PDF prints it
  // (crm#1886): ocr = the digits of invoice_number plus a Luhn check digit,
  // invoice_number = the number as it is. Both null on a document that asks
  // for no payment under a reference (lib/invoices/payment-reference-fields.ts).
  payment_reference: z.string().nullable(),
  payment_reference_type: z.enum(['ocr', 'invoice_number']).nullable(),
  // The reminders Accounted sent for it (lib/invoices/reminder-fields.ts): the
  // latest one's level (1 to 3) and time, null when none, and how many.
  reminder_level: z.number().int().nullable(),
  reminder_sent_at: z.string().nullable(),
  reminder_count: z.number().int(),
  paid_at: z.string().nullable(),
  created_at: z.string(),
  /** Last change to the row; the watermark for ?updated_since. */
  updated_at: z.string(),
})

// Explicit projection: excludes user_id, company_id, and SEK-conversion
// fields not in the summary schema. Schema migrations adding columns must
// update this list before the field becomes visible on the public API.
const INVOICE_SUMMARY_COLUMNS =
  'id, invoice_number, external_invoice_number, is_self_billed, customer_id, invoice_date, due_date, status, document_type, valid_until, quote_status, currency, subtotal, vat_amount, total, remaining_amount, paid_at, created_at, updated_at'

// Customer projections: three tiers for different contexts:
//   - NAME_ONLY: default for the invoice list (inline customer_name only)
//   - LIST_CONTEXT: ?expand=customer in a LIST endpoint. Contact-summary
//     subset only: full PII like address/phone/notes/vat_number lives on
//     the dedicated customer detail endpoint. GDPR Art.5(1)(c)
//     data-minimisation: bulk fetches should not transmit a full PII
//     record per row.
// All projections deliberately omit user_id, company_id, and
// vat_number_validated_at (internal scoping / timestamp).
const CUSTOMER_NAME_ONLY_COLUMNS = 'id, name'
const CUSTOMER_LIST_CONTEXT_COLUMNS = 'id, name, customer_type, email, country, archived_at'

const CustomerInList = z.object({
  id: z.string().uuid(),
  name: z.string(),
  customer_type: z.string().describe('individual, swedish_business, eu_business or non_eu_business.'),
  email: z.string().nullable(),
  country: z.string().nullable(),
  archived_at: z.string().nullable().describe('Null while the customer is active.'),
})

// Invoice items projection: excludes invoice_id (redundant) and internal
// linkage fields not in the documented response shape.
const INVOICE_ITEM_COLUMNS =
  'id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount, created_at'

const InvoiceItemInList = InvoiceItemSchema.pick({
  id: true,
  sort_order: true,
  description: true,
  quantity: true,
  unit: true,
  unit_price: true,
  line_total: true,
  vat_rate: true,
  vat_amount: true,
  created_at: true,
})

const EXPAND = defineExpand({
  customer: CustomerInList.describe(
    'The main fields of the customer card as it is now: GET /customers/{id} has all of it. Left out when the invoice has no customer card.',
  ),
  items: z
    .array(InvoiceItemInList)
    .describe('The rows of the invoice, in no set order: sort by sort_order. GET /invoices/{id}?expand=items has more fields per row.'),
})

const InvoicesListResponse = listEnvelope(InvoiceSummary.extend(EXPAND.response))

// List filters. Currency is strict ISO-4217 (3 uppercase letters): accepting
// arbitrary 3-8 char strings would pass through to the DB filter without
// serving any documented purpose.
const ListFilters = z.object({
  status: InvoiceStatus.optional().describe(
    'Only invoices in this status. overdue = past due_date with remaining_amount > 0, partially_paid included.',
  ),
  customer_id: z.string().uuid().optional().describe('Only invoices to this customer (id).'),
  document_type: InvoiceDocumentType.optional().describe(
    'Only this document type. Default: every type.',
  ),
  // Quotes only. "expired" is derived (open AND valid_until < today), so it
  // is a predicate here rather than a stored value.
  quote_status: z
    .enum(['open', 'accepted', 'declined', 'expired'])
    .optional()
    .describe('Quotes only (implies document_type=quote). expired = open with valid_until before today.'),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, 'currency must be a 3-letter ISO-4217 code')
    .optional()
    .describe('3-letter ISO 4217 code, uppercase (e.g. SEK, EUR).'),
  // invoice_date range. The sort key is created_at (see the ordering
  // rationale in the handler), so these filters are how a caller narrows by
  // the business date.
  date_from: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Invoices with invoice_date on or after this date.'),
  date_to: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Invoices with invoice_date on or before this date.'),
})

const ListQuery = ListFilters.extend({
  ...PaginationQueryShape,
  ...UpdatedSinceQueryShape,
  ...EXPAND.query,
})

registerEndpoint({
  operation: 'invoices.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/invoices',
  summary: 'List invoices for a company.',
  description:
    'Cursor-paginated invoice list ordered by created_at DESC, id ASC (newest-registered first; the `invoice_date` column is the business date and is filterable via ?date_from / ?date_to but is not the sort key). Includes the customer name inline; pass ?expand=customer for the main fields of the customer card, ?expand=items for line items.',
  useWhen:
    'You need to enumerate invoices for a company: for AR reporting, payment matching, or building an invoice dashboard.',
  doNotUseFor:
    'Fetching a single invoice you already know the id of: use GET /api/v1/companies/{companyId}/invoices/{id}. Supplier invoices are a different resource (supplier-invoices).',
  pitfalls: [
    '?updated_since returns invoices whose own row changed: payment, crediting, sending and draft edits all move updated_at. The line items (expand=items) are written just after the invoice row and do not move it, so a page read in between can return an invoice without its new lines; the next read inside your safety margin returns it with them at the same updated_at, so replace the copy you hold by id rather than skipping a row you already have. Three things never show: the reported status turning overdue as the due date passes (compare due_date yourself), the embedded customer fields (follow the customer list\'s own ?updated_since), and an unnumbered draft deleted outright, which leaves no row behind (a numbered draft is makulerad and does appear).',
    'Draft invoices have invoice_number=null until they are sent.',
    PAYMENT_REFERENCE_PITFALL,
    INVOICE_REMINDER_PITFALL,
    'remaining_amount is what the books have open after payments (paid_amount) and the invoice\'s issued credit notes, to the öre, never below 0 (a part-paid invoice asks for it plus ore_rounding_amount, unless it is credited in part or a payment has taken the öre already); use status=paid or remaining_amount=0 to filter for closed invoices. A full credit sets it to 0 and the status to credited. A partial credit (POST /invoices/{id}/credit with lines) lowers it by what it credits and keeps the invoice\'s status; the credit that covers the rest of the total moves it to credited.',
    'A credit note is a row of its own with a total below zero. One issued in Accounted stays at status=sent (one imported from another system can be credited), and credited_invoice_id on the detail endpoint names the invoice it credits. status=credited marks the invoice its credit notes cover in full.',
    'Ordering is by created_at (registration time), not invoice_date. Backdated invoices therefore appear where they were created, not where their date falls: filter on ?date_from / ?date_to when you care about the business date.',
    'Cursor pagination: pass ?cursor=<next_cursor> from the previous response. A stale or tampered cursor is ignored and the first page is returned again.',
    'Quotes (document_type=quote, offert) carry valid_until and quote_status (open | accepted | declined | expired). "expired" is derived: an open quote past valid_until; filter with ?quote_status=expired. Quotes never book and are never payable: convert an accepted quote to an invoice in the dashboard first.',
    'The register holds invoices issued in Accounted and invoices registered from the books (already booked, linked to their verifikat). A company migrated or backfilled mid-year can still have customer invoices that exist only as journal entries and are NOT in this list. Check meta.coverage: when has_pre_register_invoices is true, treat periods before covers_from as not answered by this endpoint (query journal entries instead).',
  ],
  example: {
    response: {
      data: [
        {
          id: '0e9c…',
          invoice_number: '2026-0042',
          customer_id: 'a8f1…',
          customer_name: 'Acme AB',
          invoice_date: '2026-05-01',
          due_date: '2026-05-31',
          status: 'sent',
          document_type: 'invoice',
          currency: 'SEK',
          subtotal: 10000,
          vat_amount: 2500,
          total: 12500,
          amount_to_pay: 12500,
          ore_rounding_amount: 0,
          remaining_amount: 12500,
          payment_reference: '202600425',
          payment_reference_type: 'ocr',
          reminder_level: null,
          reminder_sent_at: null,
          reminder_count: 0,
          paid_at: null,
          created_at: '2026-05-01T09:14:33Z',
        },
      ],
      meta: {
        request_id: 'req_…',
        api_version: '2026-05-12',
        next_cursor: null,
        coverage: { covers_from: '2026-05-01', has_pre_register_invoices: true },
      },
    },
  },
  scope: 'invoices:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: InvoicesListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'invoices.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)

    // Validate ?expand against the allowlist; reject unknown values clearly.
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

    const filtersResult = ListFilters.safeParse({
      status: url.searchParams.get('status') ?? undefined,
      customer_id: url.searchParams.get('customer_id') ?? undefined,
      document_type: url.searchParams.get('document_type') ?? undefined,
      quote_status: url.searchParams.get('quote_status') ?? undefined,
      currency: url.searchParams.get('currency') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
    })
    if (!filtersResult.success) {
      return v1ValidationError(ctx, filtersResult.error)
    }
    const filters = filtersResult.data

    // Build the select clause. customer is always joined for the inline
    // customer_name; ?expand=customer upgrades it from a name-only shape to
    // the contact summary. ?expand=items pulls line items.
    const customerSelect = expand.has('customer')
      ? `customer:customers(${CUSTOMER_LIST_CONTEXT_COLUMNS})`
      : `customer:customers(${CUSTOMER_NAME_ONLY_COLUMNS})`
    const itemsSelect = expand.has('items') ? `, items:invoice_items(${INVOICE_ITEM_COLUMNS})` : ''
    // credited_invoice_id is read by the overdue rule, and with ore_rounding,
    // credited_ore_rounding and deduction_total by amount_to_pay; none of the
    // four is returned.
    const selectClause = `${INVOICE_SUMMARY_COLUMNS}, credited_invoice_id, ore_rounding, credited_ore_rounding, deduction_total, ${customerSelect}${itemsSelect}`

    // Sort by (created_at DESC, id ASC). created_at is the stable cursor
    // anchor: it's a real timestamp (passes ISO-8601 validation in
    // decodeDefaultCursor), NOT NULL, and total-orderable once id breaks
    // ties. Sorting by `invoice_date` directly broke the cursor: a Postgres
    // `date` serializes as YYYY-MM-DD, the decoder rejected it, the keyset
    // predicate was never applied, and every "next page" silently returned
    // page 1 forever while still advertising a fresh next_cursor. The
    // invoice date is still on every row and ?date_from / ?date_to filter
    // on it. Same anchor as the transactions list.
    let query = ctx.supabase
      .from('invoices')
      .select(selectClause)
      .eq('company_id', ctx.companyId!)
      .limit(limit + 1)

    // Overdue is derived from the due date and the open remainder
    // (lib/invoices/overdue.ts), never the stored status: 'sent' and
    // 'overdue' filter and report as the date says.
    const today = todayIsoStockholm()
    if (filters.status) query = filterInvoicesByReportedStatus(query, filters.status, today)
    if (filters.customer_id) query = query.eq('customer_id', filters.customer_id)
    if (filters.document_type) query = query.eq('document_type', filters.document_type)
    if (filters.quote_status) {
      query = query.eq('document_type', 'quote')
      if (filters.quote_status === 'expired') {
        query = query.eq('quote_status', 'open').lt('valid_until', todayIsoStockholm())
      } else {
        query = query.eq('quote_status', filters.quote_status)
      }
    }
    if (filters.currency) query = query.eq('currency', filters.currency)
    if (filters.date_from) query = query.gte('invoice_date', filters.date_from)
    if (filters.date_to) query = query.lte('invoice_date', filters.date_to)

    query = applyListPage(query, { updatedSince: since.value, cursor, createdAscending: false })

    // Register-coverage disclosure (meta.coverage): without it, an agent
    // reading this list for a migrated company gets a confidently
    // incomplete answer to "which invoices exist". Non-fatal on failure.
    // Read beside the list: it depends on nothing the list returns.
    const coverageRead = fetchInvoiceRegisterCoverage(ctx.supabase, ctx.companyId!).catch(
      () => NO_INVOICE_REGISTER_COVERAGE,
    )
    const { data, error } = await query

    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    // The joined customer can return as either an object or a single-element
    // array, mirroring the pattern in /companies. Pick safely.
    type CustomerObj = { id: string; name: string } & Record<string, unknown>
    type InvoiceRow = {
      id: string
      invoice_number: string | null
      external_invoice_number: string | null
      is_self_billed: boolean | null
      customer_id: string
      invoice_date: string
      due_date: string
      status: string
      document_type: string
      valid_until: string | null
      quote_status: string | null
      currency: string
      subtotal: number
      vat_amount: number
      total: number
      remaining_amount: number
      paid_at: string | null
      created_at: string
      updated_at: string
      customer: CustomerObj | CustomerObj[] | null
      items?: unknown
    } & AmountToPayRow & Record<string, unknown>

    const rows = ((data ?? []) as unknown) as InvoiceRow[]
    const trimmed = await withInvoiceReadFields(ctx.supabase, ctx.companyId!, rows.slice(0, limit))
    const hasMore = rows.length > limit

    const pickCustomer = (c: InvoiceRow['customer']): CustomerObj | null => {
      if (!c) return null
      return Array.isArray(c) ? (c[0] ?? null) : c
    }

    const invoices = trimmed.map((r) => {
      const c = pickCustomer(r.customer)
      const base = {
        id: r.id,
        invoice_number: r.invoice_number,
        external_invoice_number: r.external_invoice_number ?? null,
        is_self_billed: r.is_self_billed === true,
        customer_id: r.customer_id,
        customer_name: c?.name ?? '',
        invoice_date: r.invoice_date,
        due_date: r.due_date,
        status: effectiveInvoiceStatus(r, today) as z.infer<typeof InvoiceStatus>,
        document_type: r.document_type,
        valid_until: r.valid_until ?? null,
        quote_status: effectiveQuoteStatus(r),
        currency: r.currency,
        subtotal: r.subtotal,
        vat_amount: r.vat_amount,
        total: r.total,
        amount_to_pay: r.amount_to_pay,
        ore_rounding_amount: r.ore_rounding_amount,
        remaining_amount: r.remaining_amount,
        payment_reference: r.payment_reference,
        payment_reference_type: r.payment_reference_type,
        reminder_level: r.reminder_level,
        reminder_sent_at: r.reminder_sent_at,
        reminder_count: r.reminder_count,
        paid_at: r.paid_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
      }
      return {
        ...base,
        ...(expand.has('customer') && c ? { customer: c } : {}),
        ...(expand.has('items') ? { items: r.items ?? [] } : {}),
      }
    })

    const last = trimmed[trimmed.length - 1]
    const nextCursor = hasMore && last
      ? nextListCursor(last, since.value)
      : null

    const coverage = await coverageRead

    return paginated(invoices, {
      requestId: ctx.requestId,
      nextCursor: nextCursor ?? undefined,
      coverage: { ...coverage },
    })
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create draft invoice (or proforma / delivery_note)
// ──────────────────────────────────────────────────────────────────

// Response projection on create: same shape as the detail endpoint
// (shared module so create/detail/patch never drift).
const INVOICE_RESPONSE_COLUMNS = INVOICE_FULL_COLUMNS
const INVOICE_ITEMS_RESPONSE_COLUMNS = INVOICE_ITEM_FULL_COLUMNS

// Loose response schema: invoices have many fields; pinning every one in
// the registry is overkill until we have a real schema-drift test.
const InvoiceCreated = z.object({
  id: z.string().uuid(),
  invoice_number: z.string().nullable(),
  external_invoice_number: z.string().nullable().optional(),
  is_self_billed: z.boolean().optional(),
  customer_id: z.string().uuid(),
  invoice_date: z.string(),
  due_date: z.string(),
  status: z.string(),
  document_type: z.string(),
  // Quotes only (null otherwise): a fresh quote is numbered OF-nnn at
  // create and starts as quote_status 'open'.
  valid_until: z.string().nullable().optional(),
  quote_status: z.string().nullable().optional(),
  // Made under a VAT registration in another country: which one, and the
  // number the invoice prints. Null under the Swedish number.
  vat_registration_id: z.string().uuid().nullable().optional(),
  seller_vat_number: z.string().nullable().optional(),
  currency: z.string(),
  subtotal: z.number(),
  vat_amount: z.number(),
  total: z.number(),
  // What the invoice asks for after öresavrundning and any ROT/RUT deduction,
  // as GET /invoices/{id} returns it (crm#1487). A draft follows the company
  // setting until it is issued.
  amount_to_pay: z.number(),
  ore_rounding_amount: z.number(),
  remaining_amount: z.number(),
  deduction_buyers: DeductionBuyersResponse.optional(),
  created_at: z.string(),
})

registerEndpoint({
  operation: 'invoices.create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/invoices',
  summary: 'Create a draft invoice, proforma, or delivery note.',
  description:
    'Creates an invoice in draft status. The F-series invoice_number is allocated atomically on the first send action (PR-B-2b). Per-item VAT rates are validated against the customer\'s allowed rates (mixed-rate invoices supported). Non-SEK invoices are converted to SEK at the Riksbanken exchange rate fetched at create time and read again when :send issues the invoice. An invoice can state its own VAT treatment (vat_treatment, delivery_country for goods shipped abroad: export ruta 36, intra-EU supply ruta 35; reverse_charge_domestic for construction services, ruta 41; outside_scope for a räntefaktura\'s dröjsmålsränta, no ruta) instead of the customer\'s, validated against the legal preconditions, or be made under the company\'s VAT registration in another country (vat_registration_id). Supports skattereduktion lines (items[].deduction_type = "rot"|"rut"|"gron_teknik" with invoice-level deduction_personnummer + deduction_housing_designation, or deduction_apartment_number + deduction_brf_org_number for bostadsrätt), article linkage (items[].article_id + optional revenue_account override from the artikelregister), and project/cost-centre tagging (default_dimensions / items[].dimensions). Idempotent (mandatory Idempotency-Key). Dry-runnable: the preview returns the validated would-be invoice + items with computed totals; no journal entry is involved at draft stage (posting happens on :send). Set is_self_billed=true (with external_invoice_number + received_date) to instead register a received self-billing invoice (mottagen självfaktura, ML 17 kap 15§): a sale booked immediately with the counterparty\'s number, not a draft.',
  useWhen:
    'You need to issue a new invoice, proforma, or delivery note. Use dry-run first to confirm VAT calculations and currency conversion before committing.',
  doNotUseFor:
    'Updating an existing invoice (PATCH instead, drafts only). Issuing a credit note (use POST /:id:credit in PR-B-2b). Posting a previously-created draft to the journal (use POST /:id:send in PR-B-2b).',
  pitfalls: [
    'Idempotency-Key is mandatory; calls without it return 400.',
    'For mixed-rate invoices, set vat_rate per item explicitly. Items where vat_rate is omitted use the customer\'s default rate from getVatRules(), except for a customer with services_supplied_abroad: there only a service line takes the 0 % default, and a line of a goods article (type vara) or a ROT, RUT or grön teknik line takes the domestic 25 %.',
    'Non-SEK currencies take Riksbanken\'s rate for the delivery date, else the invoice date. A day up to a week ahead takes the latest known rate. When there is none the invoice is still created, with null SEK fields, and :send and :mark-sent read one. :mark-sent keeps a rate the draft holds, since the customer may already have the invoice.',
    'invoice_number is null on creation. The number is allocated atomically when the invoice transitions out of draft. Counting on a specific number at create time is a bug.',
    'document_type=\'delivery_note\' produces no VAT and a different number sequence (D-series). Most use cases want the default document_type=\'invoice\'.',
    'document_type=\'quote\' (offert) requires valid_until (YYYY-MM-DD, the expiry; due_date mirrors it). A quote is numbered OF-nnn from its own series at create, starts as quote_status=\'open\', never posts a journal entry, never emits invoice.created and cannot be sent-and-booked or paid: record the customer decision with POST /invoices/{id}/quote-status and convert an accepted quote to an invoice in the dashboard.',
    'is_self_billed=true registers a self-billing invoice your CUSTOMER issued on your behalf (a sale for you). It is booked immediately (not a draft, no F-number), so external_invoice_number and received_date are required and it is NOT dry-run-free of side effects on the live call. Do NOT set it for a normal invoice you issue yourself.',
    'A self-billed sale books VAT per rate as the customer\'s document does: on the summed base of each rate, or the figure in vat_breakdown (percent rates, [{ vat_rate: 25, vat_amount: 1967.2 }]) when it lies within half an öre per line of that; else 400 VAT_BREAKDOWN_MISMATCH. vat_breakdown without is_self_billed returns 400 VALIDATION_ERROR.',
    'A key whose membership in the company has the Invoicing role (invoicer) cannot register a self-billed sale: is_self_billed returns 403 FORBIDDEN (details.code INVOICER_ROUTE_NOT_ALLOWED) before anything is read, as in the dashboard.',
    'Project/cost-center tagging: pass default_dimensions ({"6":"P001"} = project, {"1":"KS01"} = kostnadsställe) for the whole invoice and/or items[].dimensions per line (per-line wins per key). Tags are stored on the draft and applied to the journal entry lines when the invoice is sent. When the company has the dimension registry enabled, unknown or archived codes are rejected at :send with 400 DIMENSION_VALIDATION_FAILED — list valid codes via GET /dimensions.',
    'ROT/RUT: set items[].deduction_type ("rot"|"rut") on labor lines plus labor_hours and work_type (Skatteverket arbetstypskod). The invoice must carry a personnummer AND housing info: deduction_housing_designation (fastighetsbeteckning) for småhus, or deduction_apartment_number + deduction_brf_org_number for bostadsrätt. Without deduction_personnummer, the personnummer on the customer card is used when the customer is an individual and the card holds a valid one; the response shows its last four digits (deduction_personnummer_last4) as for one you send, and the invoice PDF prints it as on every ROT/RUT invoice (birth date shown, last four digits hidden). The deduction is computed server-side: each line gets the full 30 % (ROT) or 50 % (RUT) unless you send deduction_amount (see below); the response exposes deduction_total and remaining_amount = total - deduction_total (Skatteverket pays the rest via 1513). Validation failures return 400 INVOICE_CREATE_ROT_RUT_VALIDATION, as does a deduction line on a quote, proforma or delivery note (a skattereduktion exists on an invoice only).',
    'A lower ROT or RUT than the lines give: send the invoice-level deduction_amount in whole kronor, e.g. 12000 when the buyer has only that much of the year\'s ceiling left. The lines, the prices and the VAT stay as they are, the customer pays the rest, and the begäran om utbetalning asks for that amount. It is spread over the deduction lines in proportion (items[].deduction_amount in the response), never higher than they give together. SEK invoices whose deduction lines are all ROT or all RUT only, not grön teknik; anything else returns 400 INVOICE_CREATE_ROT_RUT_VALIDATION. Omit it, or send null, for the full deduction.',
    'Several buyers who share the skattereduktion (ROT, RUT or grön teknik): send deduction_buyers, two to ten of { name, personnummer, share_percent }, in place of deduction_personnummer. share_percent has at most two decimals and totals 100; leave it out on every buyer to share equally. A buyer with the customer\'s name may leave out personnummer when the customer card has it. SEK invoices only. The invoice prints each buyer with their part in whole kronor, and the begäran om utbetalning has one ärende per buyer. The response shows deduction_buyers with id, name, personnummer_last4, share_percent and amount. A buyer who would get 0 kr, shares that do not total 100 and a repeated personnummer return 400 INVOICE_CREATE_ROT_RUT_VALIDATION.',
    'Grön teknik: items[].deduction_type "gron_teknik" on the labor AND material lines of the installation, work_type INSTALLATION_SOLCELLER (15 %), INSTALLATION_LAGRING or INSTALLATION_LADDPUNKT (50 %) of the line total incl. VAT. Put labor and material on lines of their own (the invoice must show the cost of labor and of material); travel, freight, machinery, projektering and rented material stay on lines without a deduction. At a fixed price (totalentreprenad) Skatteverket counts labor and material as 97 % of the price: flag a line with 97 % of it and leave 3 % on an unflagged line. Selling material only gives no reduction. labor_hours (the hours actually worked, also at a fixed price) are required on at least one line per installation type, not on every line. Personnummer and housing info are required as for ROT. The yearly ceiling is 50 000 kr per person, separate from ROT/RUT (a warning, never an error). A grön teknik line cannot share an invoice with ROT/RUT lines (400 INVOICE_CREATE_ROT_RUT_VALIDATION). The payout file comes from POST /api/rot-rut/payout-file with deduction_type gron_teknik, uploaded in Skatteverket\'s e-tjänst for grön teknik.',
    'Articles: pass items[].article_id (from the artikelregister, GET /articles) to link a line to a catalog article; price/description are still taken from the request body (the API never auto-fills from the article: send the values you want on the invoice). items[].revenue_account is the legacy wire name for an optional BAS class 1-3 posting-account override and is validated against the chart of accounts.',
    'Per-invoice VAT treatment (vat_treatment + delivery_country): the customer decides by default; an invoice can state its own supply instead. delivery_country is the ISO code of the country the GOODS are transported to, and setting it makes the invoice a supply of goods. vat_treatment export + delivery_country outside the EU (e.g. a Swedish buyer, goods shipped to NO) = export of goods: 0 %, revenue 3105, moms_ruta 36, notice "Export, undantagen från skatteplikt, ML 10 kap. 64 §". vat_treatment reverse_charge + delivery_country in another EU member state = intra-EU supply of goods: 0 %, revenue 3108, moms_ruta 35, periodisk sammanställning, notice citing Article 138 / ML 10 kap. 42 §; it needs the customer\'s vat_number to be its VIES-validated number from a member state other than Sweden (a Swedish buyer qualifies when its card carries its number from that state; its SE number does not, and a per-invoice buyer VAT number is not supported yet). vat_treatment standard = Swedish VAT at the line rates, always allowed (e.g. no export evidence, or a consumer in another member state under the distance-sales threshold). Without delivery_country, export / reverse_charge are the services treatments (3305 ruta 40, notice "Tjänst tillhandahållen utomlands, ej svensk moms, ML 6 kap. 33 §" / 3308 ruta 39) and only accepted where the customer already gets them. delivery_country alone implies the treatment (SE = standard, EU = reverse_charge, elsewhere = export). Use XI for Northern Ireland. A goods treatment allows only 0 % on its priced lines (omit vat_rate); invoice a Swedish-VAT supply separately. Refusals are 400 INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_REQUIRED, _DELIVERY_COUNTRY_MISMATCH, _BUYER_VAT_NUMBER_REQUIRED (details.reason) and _NOT_VAT_REGISTERED: the invoice never gets 0 % without the facts. The dry run returns vat_treatment, moms_ruta, reverse_charge_text, vat_treatment_override and delivery_country: check them before sending. vat_treatment reverse_charge_domestic = omvänd betalningsskyldighet for construction services (ML 16 kap. 13 §: the buyer is a construction business and the supply a construction service, which only the seller can state): 0 %, revenue 3231, moms_ruta 41, notice "Omvänd betalningsskyldighet, byggtjänster, ML 16 kap. 13 §", the buyer\'s VAT number printed. It needs customer_type swedish_business and a Swedish vat_number (SE + 12 digits) on the customer, takes no delivery_country and allows only 0 % lines; refusals are 400 INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED (details.reason: private_person, not_swedish_business, missing, not_swedish_vat_number) and _DELIVERY_COUNTRY_MISMATCH. vat_treatment outside_scope = no Swedish VAT and no ruta, for an amount that is not a supply: today the dröjsmålsränta of a räntefaktura (compensation for a late payment, ML 8 kap. 2-3 §§). Every priced line is 0 % with revenue_account on an interest-income account (825x, 826x, 831x or 836x, e.g. 8313), no delivery_country, notice "Utanför svensk mervärdesskatt: ingen omsättning i Sverige"; refusals are 400 INVOICE_VAT_TREATMENT_OUTSIDE_SCOPE_LINE (details.rows) and _DELIVERY_COUNTRY_MISMATCH. The Dröjsmålsränta page in the app makes such drafts from GET /invoices/late-payment-interest and marks the charged invoices; a draft made here does not.',
    'VAT registration in another country: vat_registration_id (GET /vat/registrations) makes the invoice under that number instead of the Swedish one, for goods sold from that country. It is chosen per invoice, not per customer. vat_treatment is then read from that country and has to be sent: standard = its VAT at the line rates (percent, one of the registration\'s rates; omitted = its highest, an article\'s Swedish rate is not used); reverse_charge_domestic = the buyer owes the VAT there, 0 %; reverse_charge + delivery_country = goods to a business in another EU country, SE included, 0 %; export + delivery_country = goods out of the EU, 0 %. A registration outside the EU has only standard and export, and its export is to any other country, Sweden included. An invoice is one of these: invoice another kind of sale separately. The invoice prints the registration\'s number (seller_vat_number), each line gets the registration\'s accounts (revenue_account, and vat_account for the VAT), and moms_ruta is null: the sale is in neither the momsdeklaration nor the periodisk sammanställning. Goods the seller sends from Sweden and installs in the country belong in ruta 42 of the momsdeklaration all the same: that figure is not worked out. A sale with the country\'s VAT to a private person in another EU country carries the warning LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY: goods sent there carry that country\'s VAT instead. is_self_billed takes no vat_registration_id. Refusals are 400 INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED (details.allowed), _DELIVERY_COUNTRY (details.required), _BUYER_VAT_NUMBER (details.reason), _NOT_VALID_ON_DATE, _CURRENCY (local VAT is invoiced in the currency of the registration), _CASH_METHOD (faktureringsmetoden only) and _LINE_UNSUPPORTED (no ROT/RUT, no accrual period, sales accounts only), 409 INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING and 404 VAT_REGISTRATION_NOT_FOUND. What only the seller can know is not checked: in the Netherlands the buyer owes the VAT when it is established there (a Dutch VAT number alone is not enough), in France when it has a French VAT number.',
    'EU customers: reverse charge (0 %, ruta 39) needs customer_type eu_business, a VIES-validated vat_number and a country other than SE. When any of those is missing the invoice is created WITH Swedish VAT and the 201 carries meta.warnings (codes EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED, EU_BUSINESS_VAT_NUMBER_MISSING, EU_BUSINESS_COUNTRY_IS_SE, each with a remediation). A Swedish rate set explicitly on a line to a validated EU or non-EU business is accepted (taxed-where-performed supplies) but flagged as SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER / SWEDISH_VAT_TO_EXPORT_CUSTOMER. Warnings never fail the request; read them before sending. Dry-run returns the same list.',
  ],
  example: {
    request: {
      customer_id: 'a8f1…',
      invoice_date: '2026-05-12',
      due_date: '2026-06-11',
      currency: 'SEK',
      items: [
        { description: 'Konsultation', quantity: 8, unit: 'tim', unit_price: 1250 },
      ],
    },
    response: {
      data: {
        id: '0e9c…',
        invoice_number: null,
        customer_id: 'a8f1…',
        invoice_date: '2026-05-12',
        due_date: '2026-06-11',
        status: 'draft',
        currency: 'SEK',
        subtotal: 10000,
        vat_amount: 2500,
        total: 12500,
        amount_to_pay: 12500,
        ore_rounding_amount: 0,
        remaining_amount: 12500,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  // A draft (or an open quote) books nothing: invoices:draft, which
  // invoices:write includes. A self-billed sale books at once and needs
  // invoices:write (checked in the handler).
  scope: 'invoices:draft',
  risk: 'medium',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: CreateInvoiceSchema },
  response: { success: dataEnvelope(InvoiceCreated) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'invoices.create',
  async (request, ctx) => {
    // Defensive: companyId comes from the URL and was already validated for
    // membership by the wrapper, but UUID-validate it before using as a DB
    // predicate: mirrors the pattern in the detail-route :id check.
    if (!z.string().uuid().safeParse(ctx.companyId).success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'companyId', message: 'companyId must be a UUID.' },
      })
    }

    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response

    const parsed = CreateInvoiceSchema.safeParse(raw.body)
    if (!parsed.success) {
      return v1ValidationError(ctx, parsed.error)
    }
    const input = parsed.data

    // vat_breakdown is the VAT a received document states: an invoice we
    // issue computes its own VAT per line (computeLineVat).
    if (input.vat_breakdown && !input.is_self_billed) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          issues: [{ field: 'vat_breakdown', message: 'vat_breakdown is only accepted with is_self_billed: true.' }],
        },
      })
    }

    // It is booked at once by the Swedish rules (lib/invoices/self-billed-sale.ts):
    // a registration left out of it silently would be a Swedish sale.
    if (input.is_self_billed && input.vat_registration_id) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          issues: [{
            field: 'vat_registration_id',
            message: 'A received self-billing invoice cannot be registered under a VAT registration in another country. Nothing was booked.',
          }],
        },
      })
    }

    // A received self-billing invoice carries no skattereduktion.
    if (input.is_self_billed && input.deduction_amount != null) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          issues: [{
            field: 'deduction_amount',
            message: 'deduction_amount is not accepted with is_self_billed: true. Nothing was booked.',
          }],
        },
      })
    }

    // Self-billing (mottagen självfaktura, ML 17 kap 15§): the customer issued
    // the invoice on our behalf, so for our books it is a SALE booked
    // immediately (never a draft). Optional flag; delegated to the shared
    // self-billed-sale service so this and the internal dashboard route agree.
    if (input.is_self_billed) {
      // Booked at once, never a draft: a key holding only invoices:draft is
      // refused before anything is read (crm#1548).
      if (!scopeSatisfied(ctx.scopes, 'invoices:write')) {
        return v1ErrorResponseFromCode('INSUFFICIENT_SCOPE', ctx.log, {
          requestId: ctx.requestId,
          details: {
            required_scope: 'invoices:write',
            granted_scopes: ctx.scopes,
            message: 'A self-billed sale is booked at once, not drafted: it needs invoices:write.',
          },
        })
      }
      // The dashboard registers one at POST /api/invoices/self-billed, a
      // route the invoicing role does not reach (lib/auth/invoicer-role.ts
      // INVOICER_API_INPUT_ROUTES): refused with its answer before anything
      // is read, dry run included.
      if (!roleAllowsApiInput(ctx.companyRole, 'invoices.create', input)) {
        return v1InvoicerRouteRefusal(ctx.log, ctx.requestId)
      }
      const externalInvoiceNumber = SelfBilledExternalInvoiceNumberSchema.safeParse(input.external_invoice_number)
      if (!externalInvoiceNumber.success || !input.received_date) {
        return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: {
            issues: [
              ...(!externalInvoiceNumber.success
                ? [{ field: 'external_invoice_number', message: 'external_invoice_number is required when is_self_billed is true.' }]
                : []),
              ...(!input.received_date
                ? [{ field: 'received_date', message: 'received_date is required when is_self_billed is true.' }]
                : []),
            ],
          },
        })
      }

      const selfBilledInput: SelfBilledSaleInput = {
        customer_id: input.customer_id,
        external_invoice_number: externalInvoiceNumber.data,
        self_billing_agreement_ref: input.self_billing_agreement_ref ?? null,
        invoice_date: input.invoice_date,
        received_date: input.received_date,
        due_date: input.due_date,
        currency: input.currency,
        notes: input.notes ?? null,
        items: input.items.map((it) => ({
          description: it.description,
          quantity: it.quantity,
          unit: it.unit ?? 'st',
          unit_price: it.unit_price,
          vat_rate: it.vat_rate,
        })),
        vat_breakdown: input.vat_breakdown ?? null,
      }

      if (ctx.dryRun) {
        const resolved = await resolveSelfBilledSaleDraft(ctx.supabase, ctx.companyId!, selfBilledInput)
        if (!resolved.ok) return selfBilledFailureResponse(resolved.failure, ctx)
        const { draft } = resolved
        return dryRunPreview(
          {
            invoice_number: null,
            customer_id: selfBilledInput.customer_id,
            customer_name: draft.customer.name,
            is_self_billed: true,
            external_invoice_number: selfBilledInput.external_invoice_number,
            self_billing_agreement_ref: selfBilledInput.self_billing_agreement_ref,
            invoice_date: selfBilledInput.invoice_date,
            received_date: selfBilledInput.received_date,
            due_date: selfBilledInput.due_date,
            status: 'sent' as const,
            currency: draft.currency,
            exchange_rate: draft.exchangeRate,
            subtotal: draft.subtotal,
            subtotal_sek: draft.subtotalSek,
            vat_amount: draft.vatAmount,
            vat_amount_sek: draft.vatAmountSek,
            total: draft.total,
            total_sek: draft.totalSek,
            remaining_amount: draft.total,
            vat_treatment: draft.vatTreatment,
            vat_rate: draft.vatRate,
            moms_ruta: draft.momsRuta,
            document_type: 'invoice' as const,
            items: draft.items,
            would_book_journal_entry: true,
          },
          { requestId: ctx.requestId, log: ctx.log },
        )
      }

      try {
        const result = await createSelfBilledSaleInvoice(ctx.supabase, ctx.companyId!, ctx.userId, selfBilledInput)
        if (!result.ok) return selfBilledFailureResponse(result.failure, ctx)
        return created(result.invoice as unknown as Record<string, unknown>, { requestId: ctx.requestId })
      } catch (err) {
        return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
      }
    }

    const documentType: InvoiceDocumentType = input.document_type || 'invoice'

    // Customer fetch (scoped to company). Not '*': only the columns the
    // builder reads. personal_number is the ROT/RUT fallback to the customer
    // card; it stays on the server (the builder stores it encrypted with its
    // last four digits) and the customer row is never echoed. `country` was missing from this list until #2783, so an
    // eu_business established in Sweden got 0 % reverse charge here and 25 %
    // on every other surface (#2025). It cannot go missing again silently:
    // the builder's customer type makes every field it reads a required key,
    // so dropping a column from this string no longer compiles.
    const { data: customer, error: customerErr } = await ctx.supabase
      .from('customers')
      .select('id, name, customer_type, vat_number, vat_number_validated, country, personal_number, services_supplied_abroad, invoice_reference, invoice_marking')
      .eq('company_id', ctx.companyId!)
      .eq('id', input.customer_id)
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

    // Shared write-builder: identical validation + computation to the
    // dashboard create/edit routes (VAT rule gating, accrual guards,
    // revenue-account override checks, server-side ROT/RUT compute +
    // personnummer encryption, currency conversion, item-row mapping).
    // A v1 caller therefore gets the same field coverage as the UI:
    // deduction lines, article linkage, and per-line dimensions included.
    const build = await buildInvoiceWriteData({
      supabase: ctx.supabase,
      companyId: ctx.companyId!,
      // A ROT/RUT invoice without deduction_personnummer takes the one on an
      // individual's customer card, as the dashboard and MCP do.
      customer,
      documentType,
      // Er referens and Märkning: the request's, else the customer card's
      // Fakturareferens (crm#1200) and Märkning (crm#1477).
      input: {
        ...input,
        your_reference: yourReferenceForNewInvoice(input.your_reference, customer) ?? undefined,
        invoice_marking: invoiceMarkingForNewInvoice(input.invoice_marking, customer) ?? undefined,
      },
    })
    if (!build.ok) {
      if ('dbError' in build) {
        return v1ErrorResponse(build.dbError, ctx.log, { requestId: ctx.requestId })
      }
      // The builder emits camelCase detail keys (internal-route convention);
      // the v1 wire shape for this code predates the builder and is
      // documented snake_case: keep it stable for existing consumers.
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
    const { invoiceFields, items: itemRows } = build
    // The claim took the card's personnummer: logged as the app logs a
    // reveal of one, the dry run included (ctx.log carries the API key).
    if (build.personnummerFromCustomerCard) {
      logCustomerPersonalNumberReveal(ctx.log, {
        purpose: 'v1_api_rot_rut_fallback',
        customerId: customer.id,
        userId: ctx.userId,
        companyId: ctx.companyId!,
      })
    }

    const payeeChoice = await resolveInvoicePayeeChoice(
      ctx.supabase,
      ctx.companyId!,
      input.currency,
      input.payment_cash_account_id,
    )
    if (!payeeChoice.ok) {
      return v1ErrorResponseFromCode(payeeChoice.code, ctx.log, {
        requestId: ctx.requestId,
        details: payeeChoice.details,
      })
    }

    // Dry-run: validation-only preview. Drafts have no journal-entry side
    // effects yet, so no pending_operations staging needed; a staged
    // preview variant belongs to :send.
    if (ctx.dryRun) {
      // Never echo the encrypted personnummer blob in a preview; last4 is
      // the display-safe representation the response columns expose too.
      const previewFields = withoutSealedNumbers(invoiceFields, itemRows)
      return dryRunPreview(
        {
          // Would-be invoice row.
          invoice_number: null,
          status: 'draft' as const,
          ...previewFields,
          payment_cash_account_id: payeeChoice.fields.payment_cash_account_id,
          payment_details: payeeChoice.fields.payment_details,
          items: itemRows,
        },
        { requestId: ctx.requestId, log: ctx.log, warnings: build.warnings },
      )
    }

    // Delivery notes get their number from a dedicated sequence on insert.
    // Invoices and proformas allocate F-series numbers via
    // ensureInvoiceNumber AFTER insert (atomic, but can fail: soft-cancel
    // on failure to preserve sequence integrity per ML 17 kap 24§).
    let invoiceNumber: string | null = null
    if (documentType === 'delivery_note') {
      const { data: dnNumber, error: dnNumberError } = await ctx.supabase.rpc('generate_delivery_note_number', {
        p_company_id: ctx.companyId!,
      })
      if (dnNumberError || !dnNumber) {
        ctx.log.error('delivery note number allocation failed', dnNumberError ?? new Error('no number'))
        return v1ErrorResponseFromCode('INVOICE_CREATE_NUMBER_ASSIGN_FAILED', ctx.log, {
          requestId: ctx.requestId,
        })
      }
      invoiceNumber = dnNumber as string
    } else if (documentType === 'quote') {
      // Quotes are numbered at insert from their own OF-series (never the
      // F-series): see generate_quote_number.
      const { data: quoteNumber, error: quoteNumberError } = await ctx.supabase.rpc('generate_quote_number', {
        p_company_id: ctx.companyId!,
      })
      if (quoteNumberError || !quoteNumber) {
        ctx.log.error('quote number allocation failed', quoteNumberError ?? new Error('no number'))
        return v1ErrorResponseFromCode('INVOICE_CREATE_NUMBER_ASSIGN_FAILED', ctx.log, {
          requestId: ctx.requestId,
        })
      }
      invoiceNumber = quoteNumber as string
    }

    const { data: invoice, error: invoiceErr } = await ctx.supabase
      .from('invoices')
      .insert({
        user_id: ctx.userId,
        company_id: ctx.companyId!,
        invoice_number: invoiceNumber,
        ...invoiceFields,
        payment_cash_account_id: payeeChoice.fields.payment_cash_account_id,
        payment_details: payeeChoice.fields.payment_details,
      })
      .select(INVOICE_RESPONSE_COLUMNS)
      .single()

    if (invoiceErr) {
      // pg_message can interpolate field values from constraint detail:       // log internally, never echo to the client.
      ctx.log.error('invoice insert failed', invoiceErr, {
        invoiceId: undefined,
        companyId: ctx.companyId,
        pgCode: invoiceErr.code,
      })
      return v1ErrorResponseFromCode('INVOICE_CREATE_INSERT_FAILED', ctx.log, {
        requestId: ctx.requestId,
        details: { pg_code: invoiceErr.code },
      })
    }

    const invoiceId = (invoice as { id: string }).id

    // Insert items. If this fails, roll back the invoice row to avoid
    // orphaned headers. Scope the rollback by company_id (defense in depth
    // against UUID collision / logic error in compensating logic) and
    // check the delete result so a double-failure is visible.
    const itemsToInsert = itemRows.map((r) => ({ ...r, invoice_id: invoiceId }))
    const { error: itemsErr } = await ctx.supabase.from('invoice_items').insert(itemsToInsert)
    if (itemsErr) {
      const { error: rollbackErr } = await ctx.supabase
        .from('invoices')
        .delete()
        .eq('id', invoiceId)
        .eq('company_id', ctx.companyId!)
      if (rollbackErr) {
        ctx.log.error(
          'invoice items insert failed AND rollback delete failed: orphaned invoice header',
          rollbackErr,
          { invoiceId, companyId: ctx.companyId, originalPgCode: itemsErr.code },
        )
      } else {
        ctx.log.error('invoice items insert failed; rolled back invoice', itemsErr, {
          invoiceId,
          companyId: ctx.companyId,
        })
      }
      return v1ErrorResponseFromCode('INVOICE_CREATE_ITEMS_FAILED', ctx.log, {
        requestId: ctx.requestId,
        details: { pg_code: itemsErr.code },
      })
    }

    // Note: F-series invoice_number is NOT allocated at draft-create.
    // Allocation happens atomically on the first :send action (Phase 2
    // PR-B-2b). Draft invoices keep invoice_number=null until then.
    // Rationale: ML 17 kap 24§ p.2 requires the löpnummer series to be
    // unbroken and to cover only issued invoices: consuming numbers for
    // drafts that are later abandoned creates legal gaps.
    // Delivery notes use a separate D-series sequence (already allocated
    // on insert above) and are NOT subject to the F-series constraint.

    // Refetch with embedded items for the response.
    const { data: complete, error: refetchErr } = await ctx.supabase
      .from('invoices')
      .select(`${INVOICE_RESPONSE_COLUMNS}, items:invoice_items(${INVOICE_ITEMS_RESPONSE_COLUMNS})`)
      .eq('id', invoiceId)
      .eq('company_id', ctx.companyId!)
      .single()

    if (refetchErr) {
      // The invoice WAS created; the items WERE inserted. Refetch failed
      // for a transient DB reason. Log it so the partial-response is
      // visible; fall back to the header without items rather than
      // mis-leading the agent with a 5xx.
      ctx.log.warn('invoice refetch after create failed; returning header without items', {
        invoiceId,
        companyId: ctx.companyId,
        pgCode: (refetchErr as { code?: string }).code,
      })
    }

    // Emit invoice.created only for real invoices: proformas and delivery
    // notes are informational and have no downstream consumer obligation.
    if (complete && documentType === 'invoice') {
      try {
        await eventBus.emit({
          type: 'invoice.created',
          payload: {
            invoice: complete as unknown as Invoice,
            companyId: ctx.companyId!,
            userId: ctx.userId,
          },
        })
      } catch (err) {
        ctx.log.warn('invoice.created emit failed', err as Error, {
          invoiceId,
          companyId: ctx.companyId,
        })
      }
    }

    // meta.warnings: why an EU customer got Swedish VAT, or a Swedish rate on
    // a reverse-charge invoice (#2749, #2558). Non-blocking; absent when clean.
    const [response] = await withAmountToPay(ctx.supabase, ctx.companyId!, [
      (complete ?? invoice) as unknown as AmountToPayRow,
    ])
    // The response columns never name the stored buyers: they are shown from
    // what was just written, without the sealed numbers.
    const buyers = apiDeductionBuyers(invoiceFields, itemRows)
    return created(buyers ? { ...response, deduction_buyers: buyers } : response, {
      requestId: ctx.requestId,
      warnings: build.warnings,
    })
  },
  { requireIdempotencyKey: true },
)
