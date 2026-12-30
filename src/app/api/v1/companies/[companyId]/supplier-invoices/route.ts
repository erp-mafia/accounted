/**
 * /api/v1/companies/{companyId}/supplier-invoices: list + register endpoints.
 *
 * GET   : list with filters (status, supplier_id, currency, invoice_date range).
 *         Cursor pagination on (created_at DESC, id ASC).
 * POST  : register a new supplier invoice. Idempotent (mandatory Idempotency-Key).
 *         Dry-runnable.
 *
 * Lifecycle: a fresh SI is created in `registered` status. Under
 * faktureringsmetoden the registration JE (Debit expense + Debit 2641 / Credit
 * 2440) is posted in the same call: failure aborts and the SI row is rolled
 * back to avoid orphaning a half-baked AP balance.
 *
 * Under kontantmetoden no JE is posted at registration; recognition is
 * deferred to :mark-paid. An EU goods acquisition (reverse_charge_kind
 * eu_goods) is the exception: ML 7 kap. 26 § puts its moms in the invoice's
 * period, at the latest the period holding the 15th of the month after
 * delivery, so it is registered as under faktureringsmetoden, dated by
 * supplierInvoiceRegistrationDate (both methods).
 *
 * `arrival_number` (ankomstnummer) is an internal counter; it does NOT carry
 * the BFL/ML 17 kap löpnummer obligation that customer invoices do. The
 * supplier-invoice number (`supplier_invoice_number`) is the seller's own
 * series and is preserved verbatim.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { Logger } from '@/lib/logger'
import { created, filedVatResponseWarning, paginated, type ResponseWarning } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import {
  applyListPage,
  nextListCursor,
  PaginationQueryShape,
  parsePaginationParams,
  parseUpdatedSince,
  UpdatedSinceQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoice } from '@/lib/supplier-invoices/create'
import {
  SUPPLIER_INVOICE_ITEM_RECORD_COLUMNS,
  SupplierInvoiceItemRecordSchema,
} from '@/lib/supplier-invoices/item-record'
import { referenceReuseNotice } from '@/lib/supplier-invoices/reference-reuse-notice'
import { filedPeriodVoucherWarning } from '@/lib/vat/voucher-filed-period-warning'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { personbilVatAboveHalf, type PlausibilityLine, type VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import type { VoucherBlockWarningInput } from '@/lib/bookkeeping/voucher-block-warnings'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { loadOpenPaymentInstructions } from '@/lib/supplier-invoices/lifecycle-stages'
import { SETTLED_SUPPLIER_INVOICE_STATUSES } from '@/lib/supplier-invoices/stages'
import { filterSupplierInvoicesByReportedStatus } from '@/lib/supplier-invoices/reported-status'
import { PAYMENT_ORDER_STATUSES } from '@/lib/payments/orders/status'
import { ISO_DATE_MESSAGE, ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { REGISTRATION_PURCHASES, type RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'

const SupplierInvoiceStatus = z.enum([
  'registered',
  'approved',
  'paid',
  'partially_paid',
  'overdue',
  'disputed',
  'credited',
  'reversed',
])

// The payment instruction already covering an unsettled invoice, read the
// way the app reads "I betalning" (loadOpenPaymentInstructions): an open bank
// payment order or a payment file. Null when nothing covers it (crm#1282).
const OpenPayment = z.object({
  batch: z.object({ id: z.string().uuid(), created_at: z.string() }).nullable(),
  payment_order: z
    .object({
      id: z.string().uuid(),
      status: z.enum(PAYMENT_ORDER_STATUSES),
      created_at: z.string(),
      // The day the bank is asked to pay, YYYY-MM-DD. Set when the order was
      // made: a later change of due_date does not move it.
      requested_execution_date: z.string(),
      // What the bank last answered (RCVD: at the bank, not signed).
      provider_status: z.string().nullable(),
      // The code of a failure that holds the order (an unknown outcome).
      provider_error_code: z.string().nullable(),
    })
    .nullable(),
  // Handed over to a connected payment provider, where a person pays it.
  // Present only then: batch and payment_order are null beside it.
  provider_handoff: z
    .object({
      id: z.string().uuid(),
      provider_name: z.string(),
      // sending: not confirmed by the provider yet; ending: being taken back or closed there.
      status: z.enum(['sending', 'sent', 'ending']),
      // Why the provider last did not let it be taken back (payment_under_way).
      refusal: z.string().nullable(),
      created_at: z.string(),
    })
    .nullable()
    .optional(),
})

const SupplierInvoiceSummary = z.object({
  id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  supplier_name: z.string(),
  arrival_number: z.number().int(),
  // NULL when the supplier's invoice carries no number (never a stand-in).
  supplier_invoice_number: z.string().nullable(),
  invoice_date: z.string(),
  due_date: z.string(),
  status: SupplierInvoiceStatus,
  currency: z.string(),
  subtotal: z.number(),
  vat_amount: z.number(),
  total: z.number(),
  paid_amount: z.number(),
  remaining_amount: z.number(),
  // The VAT registration in another country the purchase is reported under and
  // its kind there. Null: the Swedish return.
  vat_registration_id: z.string().uuid().nullable(),
  registration_purchase: z.enum(REGISTRATION_PURCHASES).nullable(),
  is_credit_note: z.boolean(),
  // A self-billing invoice the company issued in the supplier's name
  // (crm#1367): supplier_invoice_number is from the company's own series.
  is_self_billed: z.boolean(),
  self_billing_number: z.number().int().nullable(),
  self_billing_agreement_ref: z.string().nullable(),
  paid_at: z.string().nullable(),
  // Attest time. The status cannot tell: an attested invoice past its due
  // date reads 'overdue', like one nobody attested (crm#1229).
  approved_at: z.string().nullable(),
  // "Inlagd i banken": paid by hand at the bank, money not landed yet.
  // Cleared when a payment lands; books nothing.
  bank_entered_at: z.string().nullable(),
  created_at: z.string(),
  /** Last change to the row; the watermark for ?updated_since. */
  updated_at: z.string(),
  open_payment: OpenPayment.nullable(),
})

const SupplierInvoicesListResponse = listEnvelope(SupplierInvoiceSummary)

// Explicit projection.
const SI_SUMMARY_COLUMNS =
  'id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status, currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_registration_id, registration_purchase, is_credit_note, is_self_billed, self_billing_number, self_billing_agreement_ref, paid_at, approved_at, bank_entered_at, created_at, updated_at'

const SUPPLIER_NAME_ONLY_COLUMNS = 'id, name'

const ListFilters = z.object({
  status: SupplierInvoiceStatus.optional().describe(
    'Only supplier invoices in this status. approved = attested and nothing paid yet, past due or not (the row\'s status may read overdue). overdue = past due with money left, a part-paid one included (its status reads partially_paid). Every other value matches the stored status.',
  ),
  supplier_id: z.string().uuid().optional().describe('Only invoices from this supplier (id).'),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, 'currency must be a 3-letter ISO-4217 code')
    .optional()
    .describe('3-letter ISO 4217 code, uppercase (e.g. SEK, EUR).'),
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

const ListQuery = ListFilters.extend({ ...PaginationQueryShape, ...UpdatedSinceQueryShape })

registerEndpoint({
  operation: 'supplier-invoices.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/supplier-invoices',
  summary: 'List supplier invoices for a company.',
  description:
    'Cursor-paginated supplier-invoice list ordered by created_at DESC, id ASC (newest-registered first; the `invoice_date` column is the seller\'s invoice date and is filterable via ?date_from / ?date_to but is not the sort key). Filters: status, supplier_id, currency, date_from / date_to (filter by invoice_date).',
  useWhen:
    'You need to enumerate registered supplier invoices for an AP dashboard, a payment run, or a leverantörsreskontra reconciliation.',
  doNotUseFor:
    'Fetching a single supplier invoice: use GET /supplier-invoices/{id}. Listing customer invoices (different resource).',
  pitfalls: [
    '?updated_since returns supplier invoices whose own row changed: attest, payment, crediting and header edits move updated_at. Four things do not: the reported status turning overdue as the due date passes (compare due_date yourself), supplier_name (follow the supplier list\'s own ?updated_since), open_payment, which is read from the bank payment and payment file records, and an unbooked supplier invoice deleted with DELETE, which leaves no row behind.',
    'Credit notes (is_credit_note=true) appear in the same list as the originals; filter by status=credited or check the flag to separate.',
    'remaining_amount is the unpaid portion; a partially_paid SI has remaining_amount > 0.',
    'status does not say whether an invoice is attested (an attested invoice past its due date is overdue): read approved_at, which kontantmetoden companies leave null (no attest step there), or filter ?status=approved, which returns every attested invoice nothing is paid on, the overdue ones included. ?status=overdue also returns a part-paid invoice past its due date. bank_entered_at is set while a payment entered at the bank by hand has not landed; it clears itself when a payment is recorded on the invoice.',
    'An invoice a bank payment or a payment file already covers keeps its status (approved, overdue) and remaining_amount until the payment lands: read open_payment, null when nothing covers it. payment_order.provider_status RCVD means the payment waits at the bank unsigned. provider_handoff is there when the invoice is with a connected payment provider to be paid there: no payment file or bank payment takes it until a person has taken it back in Accounted.',
    'arrival_number is internal book-keeping, not the seller\'s invoice number: use supplier_invoice_number for matching to received documents.',
    'Ordering is by created_at (registration time), not invoice_date. A late-registered invoice appears where it was registered: filter on ?date_from / ?date_to when you care about the seller\'s invoice date.',
    'Cursor pagination: pass ?cursor=<next_cursor> from the previous response. A stale or tampered cursor is ignored and the first page is returned again.',
  ],
  example: {
    response: {
      data: [
        {
          id: '0e9c…',
          supplier_id: 'a8f1…',
          supplier_name: 'Office Depot AB',
          arrival_number: 42,
          supplier_invoice_number: '2026-1234',
          invoice_date: '2026-05-10',
          due_date: '2026-06-09',
          status: 'registered',
          currency: 'SEK',
          subtotal: 1000,
          vat_amount: 250,
          total: 1250,
          paid_amount: 0,
          remaining_amount: 1250,
          vat_registration_id: null,
          registration_purchase: null,
          is_credit_note: false,
          paid_at: null,
          approved_at: null,
          bank_entered_at: null,
          created_at: '2026-05-13T15:00:00Z',
          open_payment: null,
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'suppliers:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: SupplierInvoicesListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'supplier-invoices.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)

    const filtersResult = ListFilters.safeParse({
      status: url.searchParams.get('status') ?? undefined,
      supplier_id: url.searchParams.get('supplier_id') ?? undefined,
      currency: url.searchParams.get('currency') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
    })
    if (!filtersResult.success) return v1ValidationError(ctx, filtersResult.error)
    const filters = filtersResult.data

    // Sort by (created_at DESC, id ASC). created_at is the stable cursor
    // anchor: it's a real timestamp (passes ISO-8601 validation in
    // decodeDefaultCursor), NOT NULL, and total-orderable once id breaks
    // ties. Sorting by `invoice_date` directly broke the cursor: a Postgres
    // `date` serializes as YYYY-MM-DD, the decoder rejected it, the keyset
    // predicate was never applied, and every "next page" silently returned
    // page 1 forever while still advertising a fresh next_cursor.
    // invoice_date is still on every row and ?date_from / ?date_to filter
    // on it. Same anchor as the transactions list.
    let query = ctx.supabase
      .from('supplier_invoices')
      .select(`${SI_SUMMARY_COLUMNS}, supplier:suppliers(${SUPPLIER_NAME_ONLY_COLUMNS})`)
      .eq('company_id', ctx.companyId!)
      .limit(limit + 1)

    // approved and overdue are read from the attest mark and the due date,
    // every other status as stored (lib/supplier-invoices/reported-status.ts).
    if (filters.status) query = filterSupplierInvoicesByReportedStatus(query, filters.status)
    if (filters.supplier_id) query = query.eq('supplier_id', filters.supplier_id)
    if (filters.currency) query = query.eq('currency', filters.currency)
    if (filters.date_from) query = query.gte('invoice_date', filters.date_from)
    if (filters.date_to) query = query.lte('invoice_date', filters.date_to)

    query = applyListPage(query, { updatedSince: since.value, cursor, createdAscending: false })

    const { data, error } = await query
    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    type SupplierObj = { id: string; name: string } & Record<string, unknown>
    type Row = {
      id: string
      supplier_id: string
      arrival_number: number
      supplier_invoice_number: string
      invoice_date: string
      due_date: string
      status: string
      currency: string
      subtotal: number
      vat_amount: number
      total: number
      paid_amount: number
      remaining_amount: number
      vat_registration_id: string | null
      registration_purchase: RegistrationPurchase | null
      is_credit_note: boolean
      is_self_billed: boolean | null
      self_billing_number: number | null
      self_billing_agreement_ref: string | null
      paid_at: string | null
      approved_at: string | null
      bank_entered_at: string | null
      created_at: string
      updated_at: string
      supplier: SupplierObj | SupplierObj[] | null
    } & Record<string, unknown>

    const rows = ((data ?? []) as unknown) as Row[]
    const trimmed = rows.slice(0, limit)
    const hasMore = rows.length > limit

    const pickSupplier = (s: Row['supplier']): SupplierObj | null => {
      if (!s) return null
      return Array.isArray(s) ? (s[0] ?? null) : s
    }

    // The same read as the app's "I betalning": a failed read fails the call,
    // since a null open_payment would say nothing pays the invoice.
    let openPayments: Awaited<ReturnType<typeof loadOpenPaymentInstructions>>
    try {
      openPayments = await loadOpenPaymentInstructions(
        ctx.supabase,
        ctx.companyId!,
        trimmed.filter((r) => !SETTLED_SUPPLIER_INVOICE_STATUSES.has(r.status)).map((r) => r.id),
      )
    } catch (openError) {
      return v1ErrorResponse(openError, ctx.log, { requestId: ctx.requestId })
    }

    const supplier_invoices = trimmed.map((r) => {
      const s = pickSupplier(r.supplier)
      return {
        id: r.id,
        supplier_id: r.supplier_id,
        supplier_name: s?.name ?? '',
        arrival_number: r.arrival_number,
        supplier_invoice_number: r.supplier_invoice_number,
        invoice_date: r.invoice_date,
        due_date: r.due_date,
        status: r.status,
        currency: r.currency,
        subtotal: r.subtotal,
        vat_amount: r.vat_amount,
        total: r.total,
        paid_amount: r.paid_amount,
        remaining_amount: r.remaining_amount,
        vat_registration_id: r.vat_registration_id ?? null,
        registration_purchase: r.registration_purchase ?? null,
        is_credit_note: r.is_credit_note,
        is_self_billed: r.is_self_billed === true,
        self_billing_number: r.self_billing_number ?? null,
        self_billing_agreement_ref: r.self_billing_agreement_ref ?? null,
        paid_at: r.paid_at,
        approved_at: r.approved_at,
        bank_entered_at: r.bank_entered_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
        open_payment: openPayments.get(r.id) ?? null,
      }
    })

    const last = trimmed[trimmed.length - 1]
    const nextCursor = hasMore && last
      ? nextListCursor(last, since.value)
      : null

    return paginated(supplier_invoices, {
      requestId: ctx.requestId,
      nextCursor: nextCursor ?? undefined,
    })
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: register supplier invoice
// ──────────────────────────────────────────────────────────────────

// default_dimensions must stay in this projection: the inserted row is passed
// straight to createSupplierInvoiceRegistrationEntry, which reads the bag off
// the row - dropping the column here silently untags the registration JE.
const SI_RESPONSE_COLUMNS =
  'id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, received_date, delivery_date, status, currency, exchange_rate, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, vat_treatment, reverse_charge, reverse_charge_kind, vat_registration_id, registration_purchase, payment_reference, paid_amount, remaining_amount, is_credit_note, credited_invoice_id, is_self_billed, self_billing_number, self_billing_agreement_ref, document_id, registration_journal_entry_id, payment_journal_entry_id, notes, default_dimensions, created_at, updated_at'

const SupplierInvoiceCreated = z.object({
  id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  arrival_number: z.number().int(),
  supplier_invoice_number: z.string(),
  invoice_date: z.string(),
  due_date: z.string(),
  status: z.string(),
  currency: z.string(),
  subtotal: z.number(),
  vat_amount: z.number(),
  total: z.number(),
  remaining_amount: z.number(),
  vat_registration_id: z.string().uuid().nullable(),
  registration_purchase: z.enum(REGISTRATION_PURCHASES).nullable(),
  is_credit_note: z.boolean(),
  is_self_billed: z.boolean(),
  self_billing_number: z.number().int().nullable(),
  self_billing_agreement_ref: z.string().nullable(),
  // The self-billing invoice's document, archived at registration.
  document_id: z.string().uuid().nullable(),
  registration_journal_entry_id: z.string().uuid().nullable(),
  created_at: z.string(),
  // Partial for the answer below when the registered invoice cannot be read
  // back: the rows as they were inserted, without what only the stored ones have.
  items: z
    .array(SupplierInvoiceItemRecordSchema.partial({ id: true, vat_account: true, self_assessed_vat_account: true }))
    .describe(
      'The rows as registered, in no set order: sort by sort_order. id is missing only when the invoice was registered and could not be read back: GET /supplier-invoices/{id}?expand=items has it.',
    ),
})

registerEndpoint({
  operation: 'supplier-invoices.create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/supplier-invoices',
  summary: 'Register a new supplier invoice.',
  description:
    'Creates a supplier invoice in `registered` status and posts the registration journal entry under faktureringsmetoden (Debit expense + Debit 2641 Ingående moms / Credit 2440 Leverantörsskulder). Under kontantmetoden no JE is posted at this stage, except for an EU goods acquisition (reverse_charge_kind eu_goods): ML 2023:200 7 kap. 26 § puts its reverse-charge moms in the period the invoice is issued whatever the accounting method, so it is booked like under faktureringsmetoden and its payment clears 2440. Under both methods an EU goods registration is dated on the invoice date, or on the 15th of the month after delivery_date when that is earlier (7 kap. 26 §: the moms belongs at the latest to the period holding that day); send delivery_date to apply it. Under defer_invoice_booking (faktureringsmetoden, Registrera men bokför inte) no JE is posted either: book it afterwards with POST /supplier-invoices/{id}/book. Idempotent (mandatory Idempotency-Key). Dry-runnable.',
  useWhen:
    'You\'re registering an incoming leverantörsfaktura. Use dry-run first to validate VAT calculations + period-lock state before committing.',
  doNotUseFor:
    'Marking an existing SI as paid (use POST /:id/mark-paid). Issuing a credit note (use POST /:id/credit). Customer invoices (different resource).',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'A dry run answers the would-be verifikat in preview.verifikat (entry_date, lines with account_number, debit_amount, credit_amount), null when the registration posts none (kontantmetoden, defer_invoice_booking), and refuses what the commit refuses: a line account that is deactivated or not in BAS 2026 returns 400 ACCOUNTS_NOT_IN_CHART. A BAS account merely missing from the chart passes; the commit adds it.',
    'invoice_date must fall within an open fiscal period: a date covered by a locked period or the company-wide bookkeeping lock returns 400 PERIOD_LOCKED.',
    'Under faktureringsmetoden the registration JE is posted with the SI row. A failed JE fails the call, and the SI row is taken out again (a JE that was posted is reversed, and its SI row stays with status reversed). When that cannot be done either, the answer is 409 SI_CREATE_KEPT_UNBOOKED with details.supplier_invoice_id: the invoice stays, so do not register it a second time. The message says what to do with it. To create it again after a delete, send a new Idempotency-Key: the old one replays the refusal. When the invoice was paid privately and its expense claim was refused with a code of its own, that code is the answer, and details.supplier_invoice_id says that the invoice stays.',
    'supplier_id must reference an existing, non-archived supplier in the same company: 404 SUPPLIER_NOT_FOUND otherwise.',
    'A payment_reference (OCR) already on one other live invoice of the supplier, or on one with the same invoice_date and amount, is registered anyway, never a 409: meta.warnings carries SUPPLIER_INVOICE_REFERENCE_REUSED, on the dry run too, with supplier_invoice_id and details.payment_reference_reused naming that invoice (number or arrival_number, invoice_date, total, voucher, and payment.state: paid, in_payment, partially_paid or unpaid). It may be the same invoice registered twice: check before it is paid. On two or more invoices with other dates or amounts nothing is said: that is how a supplier invoicing through a fakturaservice looks.',
    'A verifikat dated in a momsperiod whose declaration is already filed is posted anyway (filing locks nothing). Its date is the invoice_date, or for EU goods the 15th of the month after delivery_date when that is earlier, so an invoice dated after a filed period can still post into it. When the verifikat moves a ruta of that period, meta.warnings carries VAT_PERIOD_ALREADY_FILED with details.filed_periods, on the dry run too. The filed declaration may need a correction.',
    'Rows that deduct more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §) are still registered, and meta.warnings carries PERSONBIL_VAT_ABOVE_HALF, on the dry run too, also when the payment books the invoice (kontantmetoden): show the user its text, which says when the full VAT is right.',
    'Duplicate (supplier_id, supplier_invoice_number) returns 409 SI_CREATE_DUPLICATE_INVOICE_NUMBER. details.existing names the invoice that holds the number: id, status, paid_at (null until it is paid in full), remaining_amount and voucher (the verifikat it is booked on, e.g. label "A71"; null while it is not booked), so you can tell whether it is paid already. Use the credit flow on the original instead of re-registering with a tweaked number.',
    'Foreign currency: omit exchange_rate and the server fetches Riksbanken\'s rate for invoice_date (ML 8 kap 21-23 §); an invoice_date up to a week ahead takes the latest known rate. If no rate can be resolved the create is refused with 400 SI_FX_RATE_MISSING rather than stored unconverted: pass exchange_rate explicitly to proceed. A SEK invoice needs no rate and gets total_sek = total.',
    'exchange_rate is SEK per 1 unit of the invoice currency and must satisfy 0 < rate < 100000, the same bounds the supplier_invoices CHECK enforces. Out-of-range values return 400 VALIDATION_ERROR; passing an invoice total where a rate belongs is the usual cause.',
    'Project/cost-center tagging: pass default_dimensions ({"6":"P001"} = project, {"1":"KS01"} = kostnadsställe) for the whole invoice and/or items[].dimensions per line (per-line wins per key). Omitted default_dimensions takes the default_dimensions of the supplier; {} registers the invoice untagged. The registration JE lines are tagged accordingly. When the company has the dimension registry enabled, unknown or archived codes are rejected with 400 DIMENSION_VALIDATION_FAILED: list valid codes via GET /dimensions.',
    'Tjänstepension invoices (Avanza etc.): set items[].apply_slp=true on the 741x premium line and the registration JE also books särskild löneskatt (debit 7533 / credit 2514 at 24.26% of the line amount) beyond the payable: 2440 stays at the invoice total. apply_slp on a non-741x account returns 400 SI_CREATE_SLP_INVALID_ACCOUNT.',
    'Underlag: upload the invoice PDF with POST /documents first and pass its id as document_id. The document is stored on the invoice and linked to the registration verifikat. A document that is missing, belongs to another company, or is already linked returns 400 SI_CREATE_INVALID_INPUT.',
    'Paid privately (eget utlägg): set paid_with_private_funds=true. The invoice is registered as paid and one verifikat books the expense against the payer: the owner (2893 AB, 2018 EF; claimant_name names them) or an employee (employee_id, 2820). payment_date is the out-of-pocket date (defaults to invoice_date). inbox_item_id takes the underlag from an inbox item and is only accepted on this path. With reverse charge the verifikat also books the fiktiv moms and basis pair the registration would, and the payer is owed the net. A line on the payer\'s own account (2820, 2893, 2018, or 2890 for a förening member) returns 400 EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT (details.account): the verifikat credits that account itself, so put the line on the account for what was bought. Not combinable with periodisering.',
    'Begränsat avdrag under omvänd skattskyldighet (ML 2023:200 13 kap. 29 §, e.g. blandad verksamhet): items[].reverse_charge_deduction_share (0 to 1) is the share of the line\'s self-assessed moms deducted on 2645/2647 (ruta 48). The output moms on 2614/2624/2634 (ruta 30-32) and the basis pair stay whole, the rest of the moms is booked as cost on the line\'s account, and the payable stays the net. Omitted or 1 = all of it. On an invoice without reverse charge, on a line with an amount of 0 or below, or on a line whose account reports ruta 20-24 itself (4535 and the like) it returns 400 SI_CREATE_INVALID_INPUT (details.reason reverse_charge_deduction_share_without_reverse_charge or reverse_charge_deduction_share_row). Moms the supplier charged is limited with items[].vat_amount instead.',
    'Reverse charge from a supplier in another EU country books the basis pair as services (4535/4598, momsdeklaration ruta 21) unless reverse_charge_kind says "eu_goods" (4515/4598, ruta 20); the fiktiv moms on 2645/2614 is the same. reverse_charge_kind on an invoice without reverse charge, or from a supplier that is not eu_business, returns 400 SI_CREATE_INVALID_INPUT.',
    'A purchase reported under the company\'s VAT registration in another country (GET /vat/registrations): send vat_registration_id and registration_purchase, never vat_treatment, reverse_charge or reverse_charge_kind (400 SI_VAT_REGISTRATION_TREATMENT). items[].vat_rate and items[].reverse_charge_rate are then that country\'s rates as fractions (0.21), and nothing reaches the Swedish momsdeklaration. local_vat: the VAT charged is debited on the registration\'s input VAT account; vat_rate omitted is its highest rate, vat_amount may be lower (the rest is cost), and a line with amount 0 and only vat_amount works (VAT paid to Customs). local_reverse_charge, eu_acquisition and import: the supplier charged no VAT, the payable is the net, and the VAT at reverse_charge_rate (omitted: the highest rate) is booked owed and deducted on the registration\'s accounts; eu_acquisition only for a registration in an EU country. On an import the VAT is worked out on the line amounts: where Customs has another value, book the VAT on the difference in a journal entry on the same two accounts. Services bought from abroad under the main rule stay in the Swedish return, whichever VAT number the seller was given: leave vat_registration_id out. Faktureringsmetoden only (400 SI_VAT_REGISTRATION_CASH_METHOD).',
    'Periodisering: items[].accrual_period_start + accrual_period_end (and optionally accrual_balance_account: omitted, 2990 (2960 for 84xx) for a period wholly before the invoice month, else a 17xx förutbetald kostnad by cost account) spread the cost over the period under faktureringsmetoden. A 17xx account for a period wholly before the invoice month returns 400 VALIDATION_ERROR: those months are an upplupen kostnad. Refused under kontantmetoden and with reverse charge. A 29xx accrual_balance_account (e.g. 2990) books an upplupen kostnad: a period wholly before the invoice month (a period reaching that month returns 400 VALIDATION_ERROR: split the line), each month booked on its last day (debit cost / credit 29xx) right after the registration, which debits 29xx on the invoice date. A month that is locked, closed, on or before the company lock date or without a fiscal year refuses the whole registration with 400 SI_ACCRUED_COST_PERIOD_LOCKED (details.blocked); nothing is written.',
    'A company that is not VAT-registered cannot book input VAT: a line with vat_rate or vat_amount above 0 returns 400 SI_CREATE_INVALID_INPUT, and an omitted vat_rate defaults to 0. items[].vat_amount overrides line_total × vat_rate (partial deduction, rounding on the supplier\'s side).',
    'VAT is booked per rate the way the invoice states it: on the summed base of each rate (not rounded line by line), or the per-rate figure in vat_breakdown ([{ vat_rate: 0.25, vat_amount: 3864.11 }]) when it lies within half an öre per line of that. The figure is spread over the lines (items[].vat_amount in the response, at most one öre from each line\'s own rounding) so they sum to it. A figure further off, a rate the lines do not carry or leave out, or a rate with an items[].vat_amount override returns 400 VAT_BREAKDOWN_MISMATCH.',
    'due_date is optional: omitted, it is invoice_date plus the supplier\'s default_payment_terms (30 days when unset).',
    'Självfaktura (self-billing, ML 17 kap 15 §): set is_self_billed=true and omit supplier_invoice_number. The company issues the invoice in the supplier\'s name: the number comes from the company\'s own series (company_settings.self_billing_prefix, SF-001, SF-002, ...), and the document (with "Självfakturering", the agreement and the acceptance clause) is archived as the underlag; download it with GET /supplier-invoices/{id}/self-billing-pdf. The agreement is self_billing_agreement_ref, defaulting to the supplier\'s; none gives 400 SI_SELF_BILL_AGREEMENT_MISSING. A supplier or company card missing a name, address, the seller\'s VAT number or the buyer\'s org number gives 400 SI_SELF_BILL_PARTY_INCOMPLETE. SEK only, standard Swedish VAT only, no reverse charge, no document_id, inbox_item_id or paid_with_private_funds: 400 SI_SELF_BILL_UNSUPPORTED (details.reason). To have a person review it before it takes its number, save the same body as a draft with POST /supplier-invoices/self-billing-drafts and issue it later.',
  ],
  example: {
    request: {
      supplier_id: 'a8f1…',
      supplier_invoice_number: '2026-1234',
      invoice_date: '2026-05-10',
      due_date: '2026-06-09',
      default_dimensions: { '6': 'P001' },
      items: [
        { description: 'Office supplies', amount: 1000, account_number: '5410', vat_rate: 0.25 },
      ],
    },
    response: {
      data: {
        id: '0e9c…',
        supplier_id: 'a8f1…',
        arrival_number: 42,
        supplier_invoice_number: '2026-1234',
        status: 'registered',
        total: 1250,
        registration_journal_entry_id: '7b3a…',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  // suppliers:register (included in suppliers:write) registers only what
  // posts nothing: the service refuses a registration that would post a
  // verifikat, a private payment or a självfaktura for such a key.
  scope: 'suppliers:register',
  risk: 'medium',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: CreateSupplierInvoiceSchema },
  response: { success: dataEnvelope(SupplierInvoiceCreated) },
})

/** The verifikat a registration posted: its own, and the utlägg verifikat when a person paid. */
async function postedVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  ids: Array<string | null>,
): Promise<VoucherBlockWarningInput[]> {
  const posted = ids.filter((id): id is string => !!id)
  if (posted.length === 0) return []
  const { data, error } = await supabase
    .from('journal_entries')
    .select('entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
    .in('id', posted)
    .eq('company_id', companyId)
  if (error) return []
  return ((data ?? []) as Array<{ entry_date: string; lines: Array<{ account_number: string; debit_amount: unknown; credit_amount: unknown }> | null }>).map(
    (entry) => ({
      entry_date: entry.entry_date,
      lines: (entry.lines ?? []).map((line) => ({
        account_number: line.account_number,
        debit_amount: Number(line.debit_amount) || 0,
        credit_amount: Number(line.credit_amount) || 0,
      })),
    }),
  )
}

/**
 * Advice about a registration that goes through, the same on the dry run
 * and on the created answer, and never a refusal: a key has nobody to ask.
 *
 *   - SUPPLIER_INVOICE_REFERENCE_REUSED (crm#2253): the payment reference is
 *     on another invoice of the supplier in a way the editor asks a person
 *     about (lib/supplier-invoices/reference-reuse-notice.ts); details name
 *     that invoice and whether it is paid.
 *   - VAT_PERIOD_ALREADY_FILED: the verifikat changes the underlag for a
 *     momsdeklaration already filed, as the editor's hint beside the date
 *     says (lib/vat/voucher-filed-period-warning.ts).
 *   - PERSONBIL_VAT_ABOVE_HALF: the verifikat deducts more than half the moms
 *     on leasing or hiring a personbil, as the editor's caption under the row
 *     says (lib/bookkeeping/voucher-plausibility.ts). Judged on the rows
 *     (`rowLines`) too: the verifikat has not the row's account when its cost
 *     is periodiserad, and there is none before the payment under
 *     kontantmetoden, which does not ask again.
 *
 * A check that cannot be made says nothing, logged.
 */
async function registrationAdvice(
  supabase: SupabaseClient,
  companyId: string,
  log: Logger,
  reference: Parameters<typeof referenceReuseNotice>[2],
  verifikat: VoucherBlockWarningInput[],
  rowLines: PlausibilityLine[],
): Promise<ResponseWarning[]> {
  const [reuse, filed] = await Promise.all([
    referenceReuseNotice(supabase, companyId, reference, log),
    Promise.all(verifikat.map((entry) => filedPeriodVoucherWarning(supabase, companyId, entry, 'booking'))).catch(
      (err: unknown): Array<VoucherWarning | null> => {
        log.warn('filed VAT period check failed on a v1 registration (continuing)', err as Error)
        return []
      },
    ),
  ])
  const [personbil] = [rowLines, ...verifikat.map((entry) => entry.lines)].flatMap((lines) => personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount) ?? [])
  return [
    ...(reuse
      ? [
          {
            code: 'SUPPLIER_INVOICE_REFERENCE_REUSED',
            message_sv: reuse.message_sv,
            message_en: reuse.message_en,
            supplier_invoice_id: reuse.reused.invoice.id,
            details: { payment_reference_reused: reuse.reused },
          },
        ]
      : []),
    ...filed.filter((warning): warning is VoucherWarning => warning !== null).map(filedVatResponseWarning),
    ...(personbil ? [{ code: personbil.code, message_sv: personbil.message_sv, message_en: personbil.message_en }] : []),
  ]
}

/** What the rows book in the end, in kronor: each cost and its ingående moms. None under reverse charge or another country's registration. */
function rowsAsLines(
  invoice: { currency?: string | null; exchange_rate?: number | null; reverse_charge?: boolean | null; vat_registration_id?: string | null },
  items: ReadonlyArray<{ account_number: string; line_total: number; vat_amount: number }>,
): PlausibilityLine[] {
  const rate = isKronorCurrency(invoice.currency) ? 1 : Number(invoice.exchange_rate) || 0
  if (invoice.reverse_charge || invoice.vat_registration_id || rate <= 0) return []
  const inputVatAccount = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')
  return items.flatMap((item) => [
    { account_number: item.account_number, debit_amount: sekOfForeign(Number(item.line_total) || 0, rate), credit_amount: 0 },
    { account_number: inputVatAccount, debit_amount: sekOfForeign(Number(item.vat_amount) || 0, rate), credit_amount: 0 },
  ])
}

// Swedish VAT rates per ML 2 kap 1 § + Skatteverket's 2026 satser. Allow
// 0 (export / undantag / reverse charge), 6 (livsmedel / kultur), 12 (food
// service / hotel), 25 (default). A misstated rate flows straight into the
// registration JE → momsdeklaration Ruta 48 + INK2R, so an API caller's rate
// is checked here. The dashboard form takes any typed percentage, which is
// why this stays a door rule and not a service rule.
const ALLOWED_SV_VAT_RATES = new Set<number>([0, 0.06, 0.12, 0.25])

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'supplier-invoices.create',
  async (request, ctx) => {
    if (!z.string().uuid().safeParse(ctx.companyId).success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'companyId', message: 'companyId must be a UUID.' },
      })
    }

    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response

    const parsed = CreateSupplierInvoiceSchema.safeParse(rawBodyResult.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const body = parsed.data

    // Under a VAT registration in another country its own rates decide.
    const badRate = body.vat_registration_id
      ? -1
      : body.items.findIndex((item) => item.vat_rate != null && !ALLOWED_SV_VAT_RATES.has(item.vat_rate))
    if (badRate !== -1) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          issues: [
            {
              field: `items[${badRate}].vat_rate`,
              message: 'vat_rate must be one of 0, 0.06, 0.12, or 0.25 (ML 2 kap 1 §).',
            },
          ],
          attempted_rate: body.items[badRate].vat_rate,
          allowed_rates: [0, 0.06, 0.12, 0.25],
        },
      })
    }

    // Every rule lives in the shared service, so this door and the dashboard
    // register an invoice the same way (lib/supplier-invoices/create.ts).
    const result = await createSupplierInvoice(
      { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
      body,
      { dryRun: ctx.dryRun, registerOnly: !scopeSatisfied(ctx.scopes, 'suppliers:write') },
    )
    if (!result.ok) {
      if (result.error) return v1ErrorResponse(result.error, ctx.log, { requestId: ctx.requestId })
      return v1ErrorResponseFromCode(result.code, ctx.log, {
        requestId: ctx.requestId,
        details: result.details,
        ...(result.messageSv ? { messageSv: result.messageSv, messageEn: result.messageEn } : {}),
      })
    }
    const advice = (
      invoice: { id?: string; supplier_invoice_number: string | null; invoice_date: string; total: number; currency: string },
      verifikat: VoucherBlockWarningInput[],
      rowLines: PlausibilityLine[],
    ) =>
      registrationAdvice(
        ctx.supabase,
        ctx.companyId!,
        ctx.log,
        {
          supplierId: body.supplier_id,
          number: invoice.supplier_invoice_number,
          reference: body.payment_reference ?? null,
          invoiceDate: invoice.invoice_date,
          total: invoice.total,
          currency: invoice.currency,
          ore_rounding: body.ore_rounding ?? null,
          paidPrivately: body.paid_with_private_funds === true,
          ...(invoice.id ? { excludeInvoiceId: invoice.id } : {}),
        },
        verifikat,
        rowLines,
      )

    if (result.dryRun) {
      const warnings = [
        ...result.warnings,
        ...(await advice(result.preview, result.preview.verifikat ? [result.preview.verifikat] : [], rowsAsLines(result.preview, result.preview.items))),
      ]
      return dryRunPreview(result.preview, { requestId: ctx.requestId, log: ctx.log, ...(warnings.length > 0 ? { warnings } : {}) })
    }

    // Refetch with the response projection and the items, beside the verifikat the advice reads.
    // read-error-ignored: the invoice is already registered and booked; a failed refetch answers with the row the route holds, and an error would invite a second registration
    const [{ data: complete }, posted] = await Promise.all([
      ctx.supabase
        .from('supplier_invoices')
        .select(`${SI_RESPONSE_COLUMNS}, items:supplier_invoice_items(${SUPPLIER_INVOICE_ITEM_RECORD_COLUMNS})`)
        .eq('company_id', ctx.companyId!)
        .eq('id', result.invoice.id)
        .maybeSingle(),
      postedVerifikat(ctx.supabase, ctx.companyId!, [result.registrationJournalEntryId, result.paymentJournalEntryId]),
    ])

    const warnings = [
      ...result.warnings,
      ...(await advice(
        {
          id: result.invoice.id,
          supplier_invoice_number: result.invoice.supplier_invoice_number ?? null,
          invoice_date: result.invoice.invoice_date,
          total: Number(result.invoice.total),
          currency: result.invoice.currency ?? 'SEK',
        },
        posted,
        rowsAsLines(result.invoice, result.items),
      )),
    ]

    return created(
      complete ?? {
        ...result.invoice,
        items: result.items,
        registration_journal_entry_id: result.registrationJournalEntryId,
      },
      {
        requestId: ctx.requestId,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    )
  },
  { requireIdempotencyKey: true },
)
