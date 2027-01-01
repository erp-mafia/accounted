/**
 * Registering a supplier invoice (leverantörsfaktura): the one implementation
 * behind every door that creates one from a request body, i.e. the dashboard
 * route (POST /api/supplier-invoices) and the v1 REST route
 * (POST /api/v1/companies/:companyId/supplier-invoices).
 *
 * The two routes used to carry a copy each, and the copies drifted: the v1
 * copy validated `document_id`, `inbox_item_id`, `paid_with_private_funds`,
 * `employee_id`, `payment_date`, `ore_rounding` and the periodisering fields
 * through the shared schema and then dropped them, so an API caller's
 * underlag never reached the invoice, while the dashboard copy lacked the
 * v1 guards (reverse charge and exempt treatments carrying moms, the
 * structured period-lock answer, archived suppliers). One function now owns
 * every rule; a door only translates the result into its own envelope.
 *
 * Returns a result instead of an HTTP response so the doors can keep their
 * own error envelopes (the dashboard's `{ error }` shape, v1's
 * `{ error: { code, ... } }`) while sharing the codes.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import { eventBus } from '@/lib/events'
import {
  createSupplierInvoiceRegistrationEntry,
  buildSupplierInvoiceRegistrationEntryInput,
  buildSupplierInvoicePrivatelyPaidLines,
  largestExpenseAccount,
} from '@/lib/bookkeeping/supplier-invoice-entries'
import { buildSupplierDescription } from '@/lib/bookkeeping/supplier-invoice-description'
import {
  planExpenseClaim,
  registerExpenseClaim,
  type RegisterExpenseClaimFailure,
  type RegisterExpenseClaimInput,
} from '@/lib/expenses/expense-claims-service'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import { ownerFallbackName, resolveExpenseLiabilityAccount } from '@/lib/expenses/payer'
import { readClaimantLiabilityAccount } from '@/lib/expenses/claimant-liability-account'
import {
  ACCRUAL_RELEASE_FAILED_WARNING,
  ACCRUAL_SCHEDULE_FAILED_WARNING,
  createSchedulesForSupplierInvoice,
} from '@/lib/bookkeeping/accruals/from-invoices'
import { assertAccruedCostLinesBookable } from '@/lib/bookkeeping/accruals/accrued-cost-guard'
import { suggestExpenseBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { isSlpPensionAccount } from '@/lib/bookkeeping/slp-lines'
import { AccountsNotInChartError, isBookkeepingError } from '@/lib/bookkeeping/errors'
import { supplierInvoiceBooksOnRegistration, supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { fiscalPeriodForPreview } from '@/lib/bookkeeping/booking-period'
import type { FiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { fiscalYearToOpen } from '@/lib/bookkeeping/next-fiscal-year'
import { sellerVatIsCost } from '@/lib/bookkeeping/vat-registration'
import { supplierInvoiceStornoBusinessEvent } from '@/lib/bookkeeping/supplier-invoice-business-events'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { readOrphanOutcome } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { postingPort } from '@/lib/posting/port'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { readDuplicateNumberHolder } from '@/lib/supplier-invoices/duplicate-lookup'
import type { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import {
  resolveSupplierInvoiceExchangeRate,
  supplierInvoiceSekAmounts,
} from '@/lib/currency/supplier-invoice-rate'
import { netVat } from '@/lib/bookkeeping/gross-split'
import { multiplyOre, roundOre, sumOre } from '@/lib/money'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  defaultVatRateForTreatment,
  treatmentDeductsInputVat,
} from '@/lib/vat/supplier-invoice-line-checks'
import { allocateDocumentVat, type DocumentRateVat } from '@/lib/vat/document-vat'
import {
  groupExpenseBuckets,
  rateForStoredRowVat,
  reverseChargeDeductionRowConflict,
  reverseChargeDeductionShareOf,
  supplierInvoiceReverseChargeAccountConflict,
} from '@/lib/bookkeeping/supplier-invoice-registration-lines'
import type { ChartVatTreatments } from '@/lib/bookkeeping/vat-entries'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import {
  RELEASED_UNDERLAG_COPY_FAILED_WARNING,
  copyReleasedUnderlag,
  documentForRegistration,
} from '@/lib/supplier-invoices/released-underlag'
import { keptInvoiceAnswer, type KeptInvoice } from '@/lib/supplier-invoices/kept-invoice'
import { payableRowAccountRefusal } from '@/lib/supplier-invoices/payable-row-account'
import { parseEntityType } from '@/lib/company/entity-type'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { extractBookkeepingDetails } from '@/lib/errors/get-structured-error'
import type { SiCreateInvalidInputReason } from '@/lib/errors/structured-errors'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import {
  backfillSupplierPaymentDetails,
  inboxStatedPaymentDetails,
} from '@/lib/supplier-invoices/payment-details-backfill'
import { assessRegisteredPayee, payeeAlertWarning } from '@/lib/payments/payee-registration'
import type { Logger } from '@/lib/logger'
import { rejectSupersededInboxConversions } from '@/lib/pending-operations/supersede'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import type {
  CreateJournalEntryLineInput,
  Currency,
  EntityType,
  SupplierInvoice,
  SupplierInvoiceItem,
  SupplierInvoiceReverseChargeKind,
} from '@/types'
import { loadEntryLines, recordInboxDecision, snapshotInboxExtraction } from '@/lib/suggestion-log/inbox'
import { passed, warned, type DecisionCheck } from '@/lib/suggestion-log/checks'
import { resultAccounts } from '@/lib/suggestion-log/inbox-classify'
import { recordSupplierInvoicePaymentRow } from '@/lib/invoices/supplier-invoice-payment-row'
import { linkBasisColumns } from '@/lib/links/stamp'
import { refuseWhenPairBooked } from '@/lib/operations/inbox-pair-guard'
import { insertWithArrivalNumber } from '@/lib/supplier-invoices/arrival-number'
import { resolveSupplierInvoiceDueDate } from '@/lib/supplier-invoices/due-date'
import { invoiceDefaultDimensions } from '@/lib/suppliers/default-dimensions'
import { buildSelfBillingSnapshot, type SelfBillingSnapshot } from '@/lib/supplier-invoices/self-billing/snapshot'
import {
  archiveSelfBillingDocument,
  SELF_BILL_DOCUMENT_ARCHIVE_FAILED_WARNING,
} from '@/lib/supplier-invoices/self-billing/archive'
import { balanceAccountLineWarning } from '@/lib/supplier-invoices/balance-account-lines'
import { resolveRegistrationPurchase } from '@/lib/supplier-invoices/vat-registration'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'

export type CreateSupplierInvoiceInput = z.infer<typeof CreateSupplierInvoiceSchema>

export interface CreateSupplierInvoiceContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log: Logger
}

/** A non-blocking warning about a registration that went through. */
export interface SupplierInvoiceWarning {
  code: string
  message_sv: string
  message_en: string
}

/** One computed row of supplier_invoice_items, before the parent id is known. */
export interface ComputedSupplierInvoiceItem {
  sort_order: number
  description: string
  quantity: number
  unit: string
  unit_price: number
  line_total: number
  account_number: string
  vat_code: string | null
  vat_rate: number
  vat_amount: number
  reverse_charge_rate: number | null
  /** Under reverse charge: the share of the row's fiktiv moms deducted, below 1; null deducts all of it. */
  reverse_charge_deduction_share: number | null
  accrual_period_start: string | null
  accrual_period_end: string | null
  accrual_balance_account: string | null
  dimensions: Record<string, string>
  apply_slp: boolean
  /** Only under a VAT registration in another country: its account for the VAT deducted, null on a row without VAT. */
  vat_account?: string | null
  /** Only under a VAT registration in another country: its account for the VAT the company itself owes. */
  self_assessed_vat_account?: string | null
}

export interface CreateSupplierInvoiceFailure {
  ok: false
  /** A code from lib/errors/structured-errors.ts. */
  code: string
  details?: Record<string, unknown>
  /** Set when the refusal names the row, the account or the country; the registry's sentence otherwise. */
  messageSv?: string
  /** The English of `messageSv`. */
  messageEn?: string
  /** Set when a BookkeepingError should reach the caller verbatim. */
  error?: unknown
}

export interface CreateSupplierInvoicePreview {
  supplier_id: string
  /** The supplier's number; null on a self-billing invoice, whose number the series assigns at registration. */
  supplier_invoice_number: string | null
  is_self_billed: boolean
  /** Always null in a preview: assigned from the series when the invoice is registered. */
  self_billing_number: null
  self_billing_agreement_ref: string | null
  invoice_date: string
  due_date: string
  delivery_date: string | null
  status: 'registered' | 'paid'
  currency: string
  exchange_rate: number | null
  exchange_rate_date: string | null
  vat_treatment: string
  reverse_charge: boolean
  reverse_charge_kind: SupplierInvoiceReverseChargeKind | null
  /** Set when the purchase is reported under a VAT registration in another country. */
  vat_registration_id?: string
  registration_purchase?: RegistrationPurchase
  subtotal: number
  subtotal_sek: number | null
  vat_amount: number
  vat_amount_sek: number | null
  total: number
  total_sek: number | null
  remaining_amount: number
  is_credit_note: false
  paid_with_private_funds: boolean
  document_id: string | null
  notes: string | null
  default_dimensions: Record<string, string>
  items: ComputedSupplierInvoiceItem[]
  /** VAT per rate as booked: the document's own figure or the VAT on the summed base. */
  vat_by_rate: DocumentRateVat[]
  would_create_registration_journal_entry: boolean
  /**
   * The verifikat the registration would post, built by the commit's own
   * builders (crm#1536): the registration verifikat, or the utlägg verifikat
   * when a person paid. Null when the registration posts none (kontantmetoden,
   * defer_invoice_booking).
   */
  verifikat: SupplierInvoicePreviewVerifikat | null
}

export interface SupplierInvoicePreviewVerifikat {
  entry_date: string
  /** The räkenskapsår the registration opens, when the date is in the one after the latest. */
  opens_fiscal_year?: FiscalYearRange
  lines: Array<{
    account_number: string
    debit_amount: number
    credit_amount: number
    dimensions?: Record<string, string>
  }>
  total_debit: number
  total_credit: number
}

export interface CreatedSupplierInvoice {
  ok: true
  dryRun: false
  /** The inserted supplier_invoices row (all columns). */
  invoice: SupplierInvoice & Record<string, unknown>
  /** The item rows as inserted, carrying supplier_invoice_id. */
  items: Array<ComputedSupplierInvoiceItem & { supplier_invoice_id: string }>
  registrationJournalEntryId: string | null
  paymentJournalEntryId: string | null
  expenseClaim: { id: string; claimant_name: string; liability_account: string } | null
  warnings: SupplierInvoiceWarning[]
}

export type CreateSupplierInvoiceResult =
  | {
      ok: true
      dryRun: true
      preview: CreateSupplierInvoicePreview
      /**
       * A self-billing invoice's parties as they would be frozen now, for a
       * draft's preview document (#4105); null on any other invoice. Not in
       * the preview: the v1 dry run answers the preview as it always did.
       */
      selfBillingSnapshot: SelfBillingSnapshot | null
      /** What the registration would warn about from its lines alone (a line on a balance sheet account). */
      warnings: SupplierInvoiceWarning[]
    }
  | CreatedSupplierInvoice
  | CreateSupplierInvoiceFailure

/** A refusal with its stable reason; the error registry holds the sentence for each. */
function invalid(reason: SiCreateInvalidInputReason, extra: Record<string, unknown> = {}): CreateSupplierInvoiceFailure {
  return { ok: false, code: 'SI_CREATE_INVALID_INPUT', details: { reason, ...extra } }
}

// ── The reverse-charge rules of a supplier invoice ──────────────────────
// Shared by every door that registers one: this module, the inbox convert
// (lib/operations/inbox-convert.ts), and the MCP inbox staging with its commit
// executor (lib/pending-operations/commit.ts). The convert used to carry a
// copy without the reverse-charge leg, so a reverse-charge invoice converted
// from the inbox registered net + 25 % as the payable while the registration
// verifikat credited 2440 with the net. The MCP door defaulted every invoice
// to standard_25, so a foreign supplier's invoice posted no fiktiv moms (accounted#58).

/**
 * The invoice's reverse-charge flag and vat_treatment. The treatment is a
 * booking contract, not metadata: the engine reads `reverse_charge` for the
 * fiktiv-moms route and `vat_treatment` for whether any ingående moms may be
 * deducted at all (#2553), and it decides the rate a line that omits vat_rate
 * falls back to. When the caller sets no flag, an EU or non-EU supplier
 * defaults to reverse charge (omvänd skattskyldighet, ML 16 kap 6 §;
 * swedish-vat skill 2.1-2.3) and so does a stated treatment of
 * reverse_charge, and `vat_treatment` is forced to follow the resolved flag
 * so the two can never disagree (the engine books on one, the momsdeklaration
 * reads the other). A purchase reported under a VAT registration in another
 * country (vat_registration_id) is never a Swedish reverse charge, whoever
 * sold: its own kind says who owes that country's VAT
 * (resolveRegistrationPurchase).
 */
export function resolveSupplierInvoiceReverseCharge(
  supplierType: string | null | undefined,
  body: { reverse_charge?: boolean; vat_treatment?: string; vat_registration_id?: string | null },
): { reverseCharge: boolean; vatTreatment: string } {
  if (body.vat_registration_id) return { reverseCharge: false, vatTreatment: 'foreign_registration' }
  const foreignSupplier = supplierType === 'eu_business' || supplierType === 'non_eu_business'
  const reverseCharge = body.reverse_charge ?? (foreignSupplier || body.vat_treatment === 'reverse_charge')
  return { reverseCharge, vatTreatment: reverseCharge ? 'reverse_charge' : (body.vat_treatment ?? 'standard_25') }
}

/**
 * Goods or services under an EU supplier's reverse charge
 * (supplier_invoices.reverse_charge_kind, crm#1323): eu_goods books the basis
 * on 4515-4517 (ruta 20), eu_services or none on 4535-4537 (ruta 21). Only an
 * EU supplier's reverse-charge invoice has the choice: a non-EU supplier's
 * goods are import VAT and its services ruta 22, a Swedish supplier's
 * omvänd skattskyldighet is ruta 24, so a kind there is refused rather than
 * silently ignored.
 */
export function resolveSupplierInvoiceReverseChargeKind(
  supplierType: string | null | undefined,
  reverseCharge: boolean,
  kind: SupplierInvoiceReverseChargeKind | null | undefined,
): { ok: true; kind: SupplierInvoiceReverseChargeKind | null } | CreateSupplierInvoiceFailure {
  if (kind == null) return { ok: true, kind: null }
  if (!reverseCharge) return invalid('reverse_charge_kind_without_reverse_charge')
  if (supplierType !== 'eu_business') {
    return invalid('reverse_charge_kind_not_eu_supplier')
  }
  return { ok: true, kind }
}

/**
 * Reverse charge: the supplier charges no Swedish VAT, the buyer
 * self-assesses (ML 1 kap 2 § p.4b, 16 kap 6 § and 13 §). A line rate other
 * than 0 would book a phantom ingående moms in rutor 30 / 48. Null when every
 * line carries 0 or the invoice is not reverse charge.
 */
export function reverseChargeLineRateRefusal(
  reverseCharge: boolean,
  items: ReadonlyArray<{ vat_rate: number }>,
): CreateSupplierInvoiceFailure | null {
  if (!reverseCharge) return null
  const offending = items.findIndex((it) => it.vat_rate !== 0)
  if (offending === -1) return null
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: {
      field: `items[${offending}].vat_rate`,
      message:
        'reverse_charge invoices must have vat_rate=0 on every line item: the buyer self-assesses VAT.',
      attempted_rate: items[offending].vat_rate,
      reverse_charge: true,
    },
  }
}

/**
 * The refusal of a reverse-charge invoice with a line on a cost account that
 * cannot take the reverse charge (supplierInvoiceReverseChargeAccountConflict:
 * the basis pair beside it would declare the purchase in two boxes), by the
 * company's momskoder (`chart`). Null when no line is on such an account or
 * the invoice is not reverse charge. Every door that stores lines asks it,
 * before anything is written, also where the verifikat is booked later
 * (kontantmetoden, deferred booking): the builders never refuse.
 */
export function reverseChargeAccountRefusal(
  reverseCharge: boolean,
  items: ReadonlyArray<{ account_number: string }>,
  chart: ChartVatTreatments | null,
): CreateSupplierInvoiceFailure | null {
  if (!reverseCharge || !chart) return null
  const refused = supplierInvoiceReverseChargeAccountConflict(items, chart)
  if (!refused) return null
  const { conflict } = refused
  return {
    ok: false,
    code: 'SI_REVERSE_CHARGE_ACCOUNT',
    details: {
      field: `items[${refused.index}].account_number`,
      account_number: refused.account,
      reason: conflict.reason,
      ...(conflict.reason === 'other_box' ? { account_box: conflict.box } : {}),
    },
  }
}

/**
 * The refusal of a deduction share (reverse_charge_deduction_share) the
 * registration would not book, or null. A share only limits the deduction of
 * moms the buyer self-assesses, so it needs a reverse-charge invoice (moms
 * the supplier charged is limited with vat_amount); and it needs a row the
 * share can be booked on (reverseChargeDeductionRowConflict): a purchase on
 * a cost account that does not report ruta 20-24 itself. Asked by every door
 * that stores a share, before anything is written, with the company's
 * momskoder (`chart`, read for a reverse-charge invoice).
 */
export function reverseChargeDeductionRefusal(
  reverseCharge: boolean,
  items: ReadonlyArray<{
    account_number: string
    line_total: number
    vat_rate: number
    reverse_charge_deduction_share?: number | null
  }>,
  chart: ChartVatTreatments | null,
  currency: string,
): CreateSupplierInvoiceFailure | null {
  const index = items.findIndex((item) => item.reverse_charge_deduction_share != null)
  if (index === -1) return null
  if (!reverseCharge) {
    return invalid('reverse_charge_deduction_share_without_reverse_charge', {
      field: `items[${index}].reverse_charge_deduction_share`,
    })
  }
  if (!chart) return null
  for (const [rowIndex, item] of items.entries()) {
    if (reverseChargeDeductionShareOf(item) === null) continue
    const conflict = reverseChargeDeductionRowConflict(item, chart, currency)
    if (conflict) {
      return invalid('reverse_charge_deduction_share_row', {
        field: `items[${rowIndex}].reverse_charge_deduction_share`,
        account_number: item.account_number,
        why: conflict,
      })
    }
  }
  return null
}

/**
 * What the company owes the supplier. Reverse charge: the supplier never
 * invoices VAT, so the payable equals the net; the VAT is still tracked
 * (vat_amount) for the declaration.
 */
export function supplierInvoicePayableTotal(subtotal: number, vatAmount: number, reverseCharge: boolean): number {
  return roundOre(subtotal + (reverseCharge ? 0 : vatAmount))
}

/**
 * Why a self-billing invoice cannot be issued from this body, or null. What
 * the document cannot lawfully carry yet is refused rather than half-made:
 * reverse charge (the buyer's momsreg.nr and the notation, ML 17 kap 24 §
 * p.4 and 14), another currency (the VAT in SEK, 17 kap 29 §), a treatment
 * without Swedish VAT (an exemption reference, p.13), and an underlag or a
 * private payment (a self-billing invoice is our document and a payable).
 */
export function selfBillingUnsupportedReason(
  body: Pick<CreateSupplierInvoiceInput, 'currency' | 'document_id' | 'inbox_item_id' | 'paid_with_private_funds'>,
  reverseCharge: boolean,
  vatTreatment: string,
): 'reverse_charge' | 'currency' | 'vat_treatment' | 'document_id' | 'inbox_item_id' | 'paid_with_private_funds' | null {
  if (reverseCharge) return 'reverse_charge'
  if (body.currency && !isLedgerCurrency(body.currency)) return 'currency'
  if (!treatmentDeductsInputVat(vatTreatment)) return 'vat_treatment'
  if (body.document_id) return 'document_id'
  if (body.inbox_item_id) return 'inbox_item_id'
  if (body.paid_with_private_funds) return 'paid_with_private_funds'
  return null
}

/**
 * Register a supplier invoice. With `dryRun` every check runs and the result
 * is the row that would be written, but no ankomstnummer is drawn and nothing
 * is written.
 */
/** The refusal a register-only caller (suppliers:register) gets for a registration that posts or issues something. */
function registerOnlyRefusal(reason: 'posts_verifikat' | 'paid_privately' | 'self_billed'): CreateSupplierInvoiceFailure {
  return {
    ok: false,
    code: 'INSUFFICIENT_SCOPE',
    details: {
      required_scope: 'suppliers:write',
      reason,
      message:
        reason === 'self_billed'
          ? 'A self-billing invoice is issued with its SF number at registration: it needs suppliers:write.'
          : 'This registration posts a verifikat (faktureringsmetoden without deferred booking, or paid with private funds): it needs suppliers:write.',
    },
  }
}

export async function createSupplierInvoice(
  ctx: CreateSupplierInvoiceContext,
  body: CreateSupplierInvoiceInput,
  /**
   * registerOnly: the caller may only register what posts nothing
   * (suppliers:register, crm#1548). A registration that would post a
   * verifikat, a private payment or a självfaktura is refused before any
   * write, sequence number or document link.
   */
  options: {
    dryRun?: boolean
    registerOnly?: boolean
    /**
     * The self-billing draft this registration issues (#4105). Stamped on the
     * row in the same INSERT that draws the number; its unique index refuses
     * a second invoice from the same draft (SI_SELF_BILL_DRAFT_ALREADY_ISSUED).
     */
    selfBillingDraftId?: string
  } = {},
): Promise<CreateSupplierInvoiceResult> {
  const { supabase, companyId, userId, log } = ctx
  const dryRun = options.dryRun === true
  const paidPrivately = body.paid_with_private_funds === true
  if (options.registerOnly) {
    if (body.is_self_billed) return registerOnlyRefusal('self_billed')
    if (paidPrivately) return registerOnlyRefusal('paid_privately')
  }

  const payableAccount = payableRowAccountRefusal(body.items)
  if (payableAccount) return payableAccount

  // Särskild löneskatt (SLP): the 7533/2514 pair is only lawful on pension
  // premiums, so the flag is rejected on any non-741x account, and rejected
  // together with periodisering on the same row (the pair is computed on
  // the full line amount at registration and cannot be deferred).
  if (body.items.some((item) => item.apply_slp && !isSlpPensionAccount(item.account_number))) {
    return { ok: false, code: 'SI_CREATE_SLP_INVALID_ACCOUNT' }
  }
  if (
    body.items.some(
      (item) =>
        item.apply_slp &&
        (item.accrual_period_start || item.accrual_period_end || item.accrual_balance_account),
    )
  ) {
    return { ok: false, code: 'SI_CREATE_SLP_ACCRUAL' }
  }

  // A självfaktura is our own document and a payable: refused with an
  // underlag, an inbox item or a private payment before any of them is read
  // (the treatment rules follow once the supplier is known).
  if (body.is_self_billed) {
    if (body.vat_registration_id) {
      return { ok: false, code: 'SI_VAT_REGISTRATION_SELF_BILLED', details: { vat_registration_id: body.vat_registration_id } }
    }
    const early = selfBillingUnsupportedReason(body, false, 'standard_25')
    if (early) return { ok: false, code: 'SI_SELF_BILL_UNSUPPORTED', details: { reason: early } }
  }

  // A privately paid inbox document: the item's document is the underlag
  // and the item is settled here (registerExpenseClaim stamps
  // created_journal_entry_id; this function adds created_supplier_invoice_id).
  // The inbox extension's convert endpoint registers on 2440 only, so routing
  // the person-paid case through it would silently drop who paid.
  let inboxItem: { id: string; document_id: string | null; extracted_data: Record<string, unknown> | null } | null = null
  if (body.inbox_item_id) {
    if (!paidPrivately) {
      return invalid('inbox_item_requires_private_payment')
    }
    const { data: item, error: itemError } = await supabase
      .from('invoice_inbox_items')
      .select(`id, document_id, created_supplier_invoice_id, created_journal_entry_id, extracted_data, ${INBOX_ITEM_DOCUMENT_HOLD}`)
      .eq('id', body.inbox_item_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (itemError) return { ok: false, code: 'SI_CREATE_FAILED', error: itemError, details: { step: 'inbox_item_lookup' } }
    if (!item) {
      return invalid('inbox_item_not_found')
    }
    if (itemStage(withDocumentHold(item as DocumentHoldRow)) === 'booked') {
      return invalid('inbox_item_already_booked')
    }
    // The other half of this purchase is booked already: an utlägg of this one books it twice.
    const pairBooked = await refuseWhenPairBooked(supabase, companyId, item.id as string)
    if (pairBooked) return { ok: false, code: pairBooked.code, details: { ...pairBooked.details, reason: pairBooked.messageSv } }
    inboxItem = {
      id: item.id as string,
      document_id: (item.document_id as string | null) ?? null,
      extracted_data: (item.extracted_data as Record<string, unknown> | null) ?? null,
    }
  }
  const documentId = inboxItem ? inboxItem.document_id : body.document_id ?? null
  // The model's original reading of the inbox underlag, before anything is written.
  const extractionSnapshot = inboxItem && !dryRun ? await snapshotInboxExtraction(supabase, companyId, inboxItem) : null

  // The document is free, or it is the underlag of an invoice that was
  // credited (or reversed): released, and the new registration gets its own
  // copy when the old verifikat keeps the document (released-underlag.ts).
  // An utlägg links its document inside the claims writer, which takes no
  // copy, so it still needs a document nothing holds.
  let copyUnderlag = false
  if (documentId) {
    let usable: Awaited<ReturnType<typeof documentForRegistration>>
    try {
      usable = await documentForRegistration(supabase, companyId, documentId)
    } catch (err) {
      log.error('supplier invoice document usage lookup failed', err as Error)
      return { ok: false, code: 'SI_CREATE_FAILED', details: { step: 'document_lookup' } }
    }
    if (!usable.ok) return invalid(usable.reason)
    if (usable.copy && paidPrivately) return invalid('document_unavailable')
    copyUnderlag = usable.copy
  }

  // Supplier, scoped to the company; an archived supplier takes no new
  // invoices (the dashboard picker hides them, the API refused them).
  const { data: supplier, error: supplierError } = await supabase
    .from('suppliers')
    .select('*')
    .eq('id', body.supplier_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (supplierError) return { ok: false, code: 'SI_CREATE_FAILED', error: supplierError, details: { step: 'supplier_lookup' } }
  if (!supplier || supplier.archived_at) {
    return { ok: false, code: 'SUPPLIER_NOT_FOUND' }
  }
  // The bag the request sent ({} included), else the supplier's default
  // (accounted#144); generators apply it to every line.
  const defaultDimensions = invoiceDefaultDimensions(body.default_dimensions, supplier)

  // A foreign supplier defaults to reverse charge; the treatment follows the
  // flag (resolveSupplierInvoiceReverseCharge).
  const { reverseCharge, vatTreatment } = resolveSupplierInvoiceReverseCharge(supplier.supplier_type, body)
  const reverseChargeKind = resolveSupplierInvoiceReverseChargeKind(
    // Beside a VAT registration abroad the kind is refused as the
    // contradiction it is (resolveRegistrationPurchase below).
    supplier.supplier_type, reverseCharge, body.vat_registration_id ? null : body.reverse_charge_kind,
  )
  if (!reverseChargeKind.ok) return reverseChargeKind

  // Självfaktura (crm#1367): we issue the document, so it can only be one we
  // can make lawfully today. The agreement it is issued under comes from the
  // body or the supplier card; without one there is no self-billing (ML
  // 2023:200 17 kap 15 § p.1).
  const selfBilled = body.is_self_billed === true
  let selfBillingAgreementRef: string | null = null
  if (selfBilled) {
    const unsupported = selfBillingUnsupportedReason(body, reverseCharge, vatTreatment)
    if (unsupported) return { ok: false, code: 'SI_SELF_BILL_UNSUPPORTED', details: { reason: unsupported } }
    selfBillingAgreementRef =
      body.self_billing_agreement_ref?.trim() || (supplier.self_billing_agreement_ref as string | null)?.trim() || null
    if (!selfBillingAgreementRef) {
      return { ok: false, code: 'SI_SELF_BILL_AGREEMENT_MISSING', details: { supplier_id: body.supplier_id } }
    }
  }
  const dueDate = resolveSupplierInvoiceDueDate(body.due_date, body.invoice_date, supplier.default_payment_terms)

  const hasAccrualItems = body.items.some(
    (item) => item.accrual_period_start && item.accrual_period_end,
  )
  if (hasAccrualItems && reverseCharge) {
    // Omvänd skattskyldighet: the expense line IS the VAT base for rutor
    // 20-32: deferring the net to a 17xx interim account would corrupt the
    // momsdeklaration. Mirrors the customer-side reverse-charge guard.
    return { ok: false, code: 'SI_CREATE_ACCRUAL_REVERSE_CHARGE' }
  }
  if (hasAccrualItems && paidPrivately) {
    // Eget utlägg books the expense in one verifikat at registration:
    // there is no interim-account flow to defer.
    return invalid('accrual_with_private_payment')
  }

  const settingsRead = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking, vat_registered')
    .eq('company_id', companyId)
    .maybeSingle()
  // Fail closed (accounted#58): the method decides whether the registration
  // books now, and vat_registered whether 2641 may be booked. A failed read
  // used to mean "accrual, VAT-registered": a kontantmetod company's
  // invoice was booked at registration with moms it may not deduct.
  const method = checkAccountingMethod(settingsRead)
  if (!method.ok) {
    log.error('supplier invoice create refused: accounting method unavailable', method.error)
    return { ok: false, code: method.code, details: method.details }
  }
  const companySettings = settingsRead.data as
    | { accounting_method?: string | null; defer_invoice_booking?: boolean | null; vat_registered?: boolean | null }
    | null

  if (hasAccrualItems && method.accountingMethod !== 'accrual') {
    // Kontantmetoden recognises the cost at payment; periodisering only
    // exists under faktureringsmetoden. Reject loudly instead of silently
    // dropping the periods.
    return invalid('accrual_requires_accrual_method')
  }

  // Icke momsregistrerad verksamhet has no deduction right for input VAT
  // (avdragsrätt, 13 kap. ML 2023:200): a line carrying moms would book
  // 2641 the company can never reclaim. Reverse charge stays allowed:
  // self-assessment is a separate obligation from deduction. The inbox paths
  // fold the underlag's moms into the cost under the same rule
  // (sellerVatIsCost); a caller registering by hand sends the gross. Another
  // country's VAT is deducted by that country's registration instead.
  const vatRegistered = companySettings?.vat_registered !== false
  if (
    !body.vat_registration_id &&
    sellerVatIsCost(companySettings?.vat_registered, reverseCharge) &&
    body.items.some((item) => (item.vat_rate ?? 0) > 0 || (item.vat_amount ?? 0) > 0)
  ) {
    return invalid('vat_on_non_vat_registered')
  }

  const items: ComputedSupplierInvoiceItem[] = body.items.map((item, index) => {
    // An omitted rate follows the invoice's vat_treatment, and only for
    // VAT-registered companies; icke momsregistrerade book the gross amount
    // with no moms line (#2553).
    const vatRate = item.vat_rate ?? (vatRegistered ? defaultVatRateForTreatment(vatTreatment) : 0)
    const lineTotal = item.amount != null
      ? roundOre(item.amount)
      : multiplyOre(item.quantity ?? 1, item.unit_price ?? 0)
    // A manual VAT override (partial deduction, foreign-currency rounding,
    // supplier-side POS rounding) wins; the other lines get their share of
    // the document's VAT per rate below (allocateDocumentVat).
    const vatAmount = item.vat_amount != null ? roundOre(item.vat_amount) : netVat(lineTotal, vatRate)
    const hasAccrual = Boolean(item.accrual_period_start && item.accrual_period_end)
    return {
      sort_order: index,
      description: item.description,
      quantity: item.amount != null ? 1 : (item.quantity ?? 1),
      unit: item.amount != null ? 'st' : (item.unit || 'st'),
      unit_price: item.amount != null ? lineTotal : (item.unit_price ?? 0),
      line_total: lineTotal,
      account_number: item.account_number,
      vat_code: item.vat_code || null,
      vat_rate: vatRate,
      vat_amount: vatAmount,
      // Self-assessed RC rate (0.06/0.12/0.25) or null. For reverse charge the
      // supplier charges no VAT (vat_rate stays 0); the engine self-assesses
      // at this rate, defaulting to 25 % huvudregeln when null.
      reverse_charge_rate: reverseCharge ? (item.reverse_charge_rate ?? null) : null,
      // As sent until reverseChargeDeductionRefusal has read it; then the
      // share below 1 or null (all of it deducted).
      reverse_charge_deduction_share: item.reverse_charge_deduction_share ?? null,
      // Periodisering: frozen onto the line at create time. An omitted
      // balance account takes the form's suggestion (accounted#113): 2990
      // (2960 for 84xx) for months before the invoice month, else the 17xx
      // account the cost account's BAS convention gives.
      accrual_period_start: hasAccrual ? (item.accrual_period_start ?? null) : null,
      accrual_period_end: hasAccrual ? (item.accrual_period_end ?? null) : null,
      accrual_balance_account: hasAccrual
        ? (item.accrual_balance_account ??
          suggestExpenseBalanceAccount(item.account_number, item.accrual_period_end, body.invoice_date))
        : null,
      // Per-item dimensions bag, merged over default_dimensions on the
      // expense line at booking.
      dimensions: item.dimensions ?? {},
      apply_slp: item.apply_slp === true,
    }
  })

  // Reported under a VAT registration in another country: the registration's
  // rates and accounts, frozen on the rows, and none of the Swedish VAT rules
  // in the branch below.
  const registration = await resolveRegistrationPurchase(
    supabase,
    companyId,
    body,
    body.items.map((item, index) => ({ ...item, line_total: items[index].line_total })),
    method.accountingMethod,
  )
  if (registration && !registration.ok) return registration
  if (registration) {
    registration.rows.forEach((row, index) => Object.assign(items[index], row))
  } else {
    const reverseChargeRefusal = reverseChargeLineRateRefusal(reverseCharge, items)
    if (reverseChargeRefusal) return reverseChargeRefusal
    const reverseChargeChart = reverseCharge ? await fetchChartVatTreatments(supabase, companyId) : null
    const accountRefusal = reverseChargeAccountRefusal(reverseCharge, items, reverseChargeChart)
    if (accountRefusal) return accountRefusal
    const deductionRefusal = reverseChargeDeductionRefusal(reverseCharge, items, reverseChargeChart, body.currency ?? 'SEK')
    if (deductionRefusal) return deductionRefusal
    for (const item of items) {
      item.reverse_charge_deduction_share = reverseCharge ? reverseChargeDeductionShareOf(item) : null
    }
  }

  // Exempt (ML 10 kap) and export purchases carry no Swedish moms, so there
  // is no debiterad ingående moms to deduct: a line claiming a rate or an
  // amount contradicts the treatment (#2553).
  if (!registration && !treatmentDeductsInputVat(vatTreatment)) {
    const offending = items.findIndex((it) => it.vat_rate !== 0 || it.vat_amount !== 0)
    if (offending !== -1) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: {
          field: `items[${offending}].vat_rate`,
          message:
            `vat_treatment '${vatTreatment}' invoices must have vat_rate=0 and vat_amount=0 on every line item: the supplier charges no Swedish VAT, so there is no input VAT to deduct.`,
          attempted_rate: items[offending].vat_rate,
          vat_treatment: vatTreatment,
        },
      }
    }
  }

  // VAT per rate as the document has it: the VAT on the summed base, or the
  // figure the caller read off the document (vat_breakdown), spread back onto
  // the lines so they sum to it. Per-line rounding drifted an öre or more from
  // the document on multi-line invoices (crm#1367).
  const documentVat = allocateDocumentVat(
    items.map((item, index) => ({
      lineTotal: item.line_total,
      rate: item.vat_rate,
      overrideVat: body.items[index].vat_amount ?? null,
    })),
    body.vat_breakdown?.map((entry) => ({ rate: entry.vat_rate, vatAmount: entry.vat_amount })) ?? null,
  )
  if (!documentVat.ok) {
    return { ok: false, code: documentVat.code, details: documentVat.details }
  }
  documentVat.lineVat.forEach((lineVat, index) => {
    items[index].vat_amount = lineVat
    items[index].vat_rate = rateForStoredRowVat(items[index].line_total, items[index].vat_rate, lineVat)
  })

  const subtotal = roundOre(items.reduce((sum, i) => sum + i.line_total, 0))
  const vatAmount = roundOre(items.reduce((sum, i) => sum + i.vat_amount, 0))
  const total = supplierInvoicePayableTotal(subtotal, vatAmount, reverseCharge)

  // The parties as they are today, frozen on the row; checked before an
  // ankomstnummer or a self-billing number is drawn.
  let selfBillingSnapshot: SelfBillingSnapshot | null = null
  if (selfBilled && selfBillingAgreementRef) {
    const { data: buyer, error: buyerError } = await supabase
      .from('company_settings')
      .select('company_name, org_number, vat_number, address_line1, address_line2, postal_code, city, country, self_billing_acceptance_text')
      .eq('company_id', companyId)
      .maybeSingle()
    if (buyerError || !buyer) {
      log.error('self-billing: company settings read failed', (buyerError as Error | null) ?? new Error('no settings row'))
      return { ok: false, code: 'SI_CREATE_FAILED', details: { step: 'self_billing_company' } }
    }
    const built = buildSelfBillingSnapshot({
      supplier: supplier as Parameters<typeof buildSelfBillingSnapshot>[0]['supplier'],
      company: buyer as Parameters<typeof buildSelfBillingSnapshot>[0]['company'],
      agreementRef: selfBillingAgreementRef,
      chargesVat: items.some((item) => item.vat_rate > 0 || item.vat_amount !== 0),
    })
    if (!built.ok) return { ok: false, code: 'SI_SELF_BILL_PARTY_INCOMPLETE', details: { missing: built.missing } }
    selfBillingSnapshot = built.snapshot
  }

  // A verifikat is posted now when the invoice books at registration
  // (faktureringsmetoden, or an EU goods acquisition under kontantmetoden:
  // supplierInvoiceBooksOnRegistration), dated by
  // supplierInvoiceRegistrationDate, or a person paid (the utlägg verifikat,
  // dated by privatePurchaseDate). Answer a locked date with a structured
  // PERIOD_LOCKED instead of the trigger's generic error. The triggers stay
  // authoritative; this is for the caller.
  const booksOnRegistration = supplierInvoiceBooksOnRegistration(
    companySettings,
    { reverse_charge: reverseCharge, reverse_charge_kind: reverseChargeKind.kind },
    supplier.supplier_type as string | null,
  )
  const registrationDate = supplierInvoiceRegistrationDate(
    {
      invoice_date: body.invoice_date,
      delivery_date: body.delivery_date || null,
      reverse_charge: reverseCharge,
      reverse_charge_kind: reverseChargeKind.kind,
      registration_purchase: registration?.purchase,
    },
    supplier.supplier_type as string | null,
  )
  if (options.registerOnly && booksOnRegistration) return registerOnlyRefusal('posts_verifikat')
  if (booksOnRegistration || paidPrivately) {
    const lockVerdict = await checkPeriodLock(supabase, companyId, paidPrivately && !registration ? body.invoice_date : registrationDate)
    if (lockVerdict.locked) {
      return {
        ok: false,
        code: 'PERIOD_LOCKED',
        details: { reason: lockVerdict.reason, fiscal_period_id: lockVerdict.fiscal_period_id },
      }
    }
  }
  // An upplupen kostnad (29xx line) books its months right after the
  // registration: its month-ends are checked now, before an ankomstnummer is
  // drawn (the registration builder checks them again for every door).
  if (booksOnRegistration && hasAccrualItems) {
    try {
      await assertAccruedCostLinesBookable(supabase, companyId, body.invoice_date, items)
    } catch (err) {
      if (isBookkeepingError(err)) return { ok: false, code: 'SI_CREATE_FAILED', error: err }
      throw err
    }
  }

  // Entity type drives the credit account for privately-paid invoices:
  // AB → 2893 (skuld till aktieägare), EF → 2018 (egen insättning), or the
  // account the person's latest utlägg is on.
  let entityType: EntityType | null = null
  let claimLiabilityAccount: string | null = null
  if (paidPrivately) {
    const { data: company, error: companyError } = await supabase
      .from('companies')
      .select('entity_type')
      .eq('id', companyId)
      .single()
    if (companyError) return { ok: false, code: 'SI_CREATE_FAILED', error: companyError, details: { step: 'entity_type' } }
    if (!company?.entity_type) {
      return {
        ok: false,
        code: 'SI_CREATE_FAILED',
        details: { reason: 'company entity_type missing, cannot pick owner account' },
      }
    }
    entityType = parseEntityType(company.entity_type)
    if (body.employee_id) {
      // Checked before the arrival-number sequence is touched: a claim the
      // service would refuse must not burn an ankomstnummer.
      const { data: employee, error: employeeError } = await supabase
        .from('employees')
        .select('id')
        .eq('id', body.employee_id)
        .eq('company_id', companyId)
        .maybeSingle()
      if (employeeError) return { ok: false, code: 'SI_CREATE_FAILED', error: employeeError, details: { step: 'employee' } }
      if (!employee) return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
    }
    // For the same reason: the utlägg credits this account itself, so the
    // claims writer refuses another row on it, or on the usual account of the
    // person's kind when they have one of their own (planExpenseClaim). Netted as
    // the verifikat's rows are, where an empty row, or two that cancel out,
    // book nothing.
    const formAccount = resolveExpenseLiabilityAccount(entityType, body.employee_id ? 'employee' : 'owner')
    let account: string
    try {
      account = await readClaimantLiabilityAccount(
        supabase,
        companyId,
        { employee_id: body.employee_id ?? null, claimant_name: privateClaimantName(body, entityType) },
        formAccount,
      )
    } catch (err) {
      return { ok: false, code: 'SI_CREATE_FAILED', error: err, details: { step: 'liability_account' } }
    }
    claimLiabilityAccount = account
    const rows = groupExpenseBuckets(items, (item) => item.account_number, (item) => item.line_total, defaultDimensions)
    const taken = [account, formAccount].find((own) => rows.some((row) => row.account === own && roundOre(row.amount) !== 0))
    if (taken) {
      return privatelyPaidClaimFailure({ ok: false, code: 'LINE_ON_LIABILITY_ACCOUNT', account: taken }, body.invoice_date)
    }
  }

  // Resolve the exchange rate BEFORE the arrival-number sequence is touched:
  // a foreign invoice we cannot translate must not burn an ankomstnummer, and
  // a dry run surfaces the same refusal a live commit would.
  const fx = await resolveSupplierInvoiceExchangeRate(supabase, {
    currency: body.currency,
    invoiceDate: body.invoice_date,
    suppliedRate: body.exchange_rate,
  })
  if (!fx.ok) {
    return {
      ok: false,
      code: 'SI_FX_RATE_MISSING',
      details: { currency: fx.currency, invoice_date: fx.invoiceDate },
    }
  }
  // SEK resolves to rate 1, so total_sek === total instead of NULL.
  const {
    subtotal_sek: subtotalSek,
    vat_amount_sek: vatAmountSek,
    total_sek: totalSek,
  } = supplierInvoiceSekAmounts(fx.rate, { subtotal, vatAmount, total })
  // A line on a balance sheet account a purchase rarely lands on (2893, 1930).
  const lineWarning = balanceAccountLineWarning(items)
  // Named in the preview only on an invoice that has one, so an ordinary one
  // is answered exactly as before.
  const registrationColumns = registration?.header ?? {}

  if (dryRun) {
    // The verifikat the commit would post, from the commit's own builders,
    // with its accounts judged as the engine judges them when it posts: the
    // dry run used to answer 200 for a deactivated or non-BAS account the
    // commit refuses (crm#1536).
    const verifikat = await previewRegistrationVerifikat(ctx, {
      header: {
        id: '',
        // Drawn at registration; the builders read it only for line text.
        arrival_number: null,
        supplier_invoice_number: selfBilled ? null : (body.supplier_invoice_number ?? null),
        is_self_billed: selfBilled,
        invoice_date: body.invoice_date,
        delivery_date: body.delivery_date || null,
        currency: fx.rate.currency,
        exchange_rate: fx.rate.exchangeRate,
        vat_treatment: vatTreatment,
        reverse_charge: reverseCharge,
        reverse_charge_kind: reverseChargeKind.kind,
        ...registrationColumns,
        default_dimensions: defaultDimensions,
        total,
      } as unknown as SupplierInvoice,
      items,
      supplierType: supplier.supplier_type as string,
      supplierName: supplier.name as string,
      entityType,
      claimLiabilityAccount,
      body,
      booksOnRegistration,
      paidPrivately,
      total,
      vatAmount,
      exchangeRate: fx.rate.exchangeRate,
      documentId,
      inboxItemId: inboxItem?.id,
    })
    if (!verifikat.ok) return verifikat
    return {
      ok: true,
      dryRun: true,
      preview: {
        supplier_id: body.supplier_id,
        supplier_invoice_number: selfBilled ? null : (body.supplier_invoice_number ?? null),
        is_self_billed: selfBilled,
        self_billing_number: null,
        self_billing_agreement_ref: selfBillingAgreementRef,
        invoice_date: body.invoice_date,
        due_date: dueDate,
        delivery_date: body.delivery_date ?? null,
        status: paidPrivately ? 'paid' : 'registered',
        currency: fx.rate.currency,
        exchange_rate: fx.rate.exchangeRate,
        exchange_rate_date: fx.rate.exchangeRateDate,
        vat_treatment: vatTreatment,
        reverse_charge: reverseCharge,
        reverse_charge_kind: reverseChargeKind.kind,
        ...registrationColumns,
        subtotal,
        subtotal_sek: subtotalSek,
        vat_amount: vatAmount,
        vat_amount_sek: vatAmountSek,
        total,
        total_sek: totalSek,
        remaining_amount: paidPrivately ? 0 : total,
        is_credit_note: false,
        paid_with_private_funds: paidPrivately,
        document_id: documentId,
        notes: body.notes ?? null,
        default_dimensions: defaultDimensions,
        items,
        vat_by_rate: documentVat.byRate,
        would_create_registration_journal_entry: booksOnRegistration || paidPrivately,
        verifikat: verifikat.verifikat,
      },
      selfBillingSnapshot,
      warnings: lineWarning ? [lineWarning] : [],
    }
  }

  // The scan read the supplier's giro or IBAN along with everything else;
  // a supplier that lacks them takes them now, so the invoice can go into
  // a betalfil without a detour to the supplier card. Compared with the card
  // first: an account the card does not have is an alert, and the card stays
  // as it is until a person approves the new one (lib/payments/payee-alerts.ts).
  const scannedSupplier = inboxStatedPaymentDetails(inboxItem?.extracted_data)
  const payeeAssessment = await assessRegisteredPayee(supabase, companyId, supplier.id as string, scannedSupplier)
  const statedPayee = payeeAssessment.stated
  if (payeeAssessment.alert) {
    log.info('supplier invoice states bank details the supplier card lacks', { supplierId: supplier.id, alert: payeeAssessment.alert })
  }
  if (scannedSupplier && payeeAssessment.backfill) {
    const written = await backfillSupplierPaymentDetails(supabase, companyId, supplier.id as string, scannedSupplier)
    if (Object.keys(written).length > 0) {
      log.info('supplier payment details filled from the scanned invoice', {
        supplierId: supplier.id,
        fields: Object.keys(written),
      })
    }
  }

  // Representation (BAS 6070-6079): ingående moms is deductible on a base of
  // at most 300 SEK excl. moms per person and occasion (ML 2023:200 13 kap.
  // 24-25 §§; 300 is the base, not the deduction), and a meal lost its
  // income-tax deduction in 2017 (IL 16 kap. 2 §). The engine debits 2641 for
  // the full VAT; a non-blocking warning lets the user adjust. Every
  // registration path books that VAT, so every path warns.
  const warnings: SupplierInvoiceWarning[] = []
  // Only an invoice someone will pay: a privately paid one is settled here.
  if (payeeAssessment.alert && !paidPrivately) warnings.push(payeeAlertWarning(payeeAssessment.alert))
  if (lineWarning) warnings.push(lineWarning)
  if (!reverseCharge && !registration && items.some((i) => /^607\d$/.test(i.account_number) && i.vat_amount > 0)) {
    warnings.push({
      code: 'REPRESENTATION_VAT_CAP',
      message_sv:
        'Representation (konto 6070-6079): ingående moms är avdragsgill på ett ' +
        'underlag om högst 300 kr exkl. moms per person och tillfälle ' +
        '(ML 13 kap. 24-25 §§), och en måltid är inte avdragsgill vid ' +
        'inkomstbeskattningen (IL 16 kap. 2 §). Justera momsraden manuellt om ' +
        'underlaget överstiger gränsen.',
      message_en:
        'Representation (accounts 6070-6079): input VAT is deductible on a base ' +
        'of at most SEK 300 excl. VAT per person and occasion (ML 13 kap. ' +
        '24-25 §§), and a meal is not deductible for income tax (IL 16 kap. 2 §). ' +
        'Adjust the VAT line by hand if the base exceeds the cap.',
    })
  }

  const inserted = await insertWithArrivalNumber(supabase, companyId, (arrivalNumber) => supabase
    .from('supplier_invoices')
    .insert({
      user_id: userId,
      company_id: companyId,
      supplier_id: body.supplier_id,
      document_id: documentId,
      arrival_number: arrivalNumber,
      // A self-billing invoice's number is drawn from the series by the
      // insert trigger (assign_self_billing_number), never supplied.
      supplier_invoice_number: selfBilled ? null : body.supplier_invoice_number,
      is_self_billed: selfBilled,
      self_billing_agreement_ref: selfBillingAgreementRef,
      self_billing_snapshot: selfBillingSnapshot,
      // Only the issue of a draft names one (#4105). Undefined is left out of
      // the request body, so no other registration depends on the column.
      self_billing_draft_id: selfBilled ? options.selfBillingDraftId : undefined,
      invoice_date: body.invoice_date,
      due_date: dueDate,
      delivery_date: body.delivery_date || null,
      status: paidPrivately ? 'paid' : 'registered',
      currency: fx.rate.currency,
      exchange_rate: fx.rate.exchangeRate,
      // Which day's kurs the SEK amounts were translated at: the audit trail
      // that makes them verifiable (BFL 5 kap).
      exchange_rate_date: fx.rate.exchangeRateDate,
      vat_treatment: vatTreatment,
      reverse_charge: reverseCharge,
      reverse_charge_kind: reverseChargeKind.kind,
      vat_registration_id: registration?.header.vat_registration_id ?? null,
      registration_purchase: registration?.purchase ?? null,
      payment_reference: body.payment_reference || null,
      // What the document itself says to pay to, validated. Kept on the
      // invoice even when the supplier card already has a different giro:
      // a payment compares the two instead of trusting either blindly.
      payee_bankgiro: statedPayee.payee_bankgiro,
      payee_plusgiro: statedPayee.payee_plusgiro,
      payee_iban: statedPayee.payee_iban,
      payee_bic: statedPayee.payee_bic,
      paid_with_private_funds: paidPrivately,
      subtotal,
      subtotal_sek: subtotalSek,
      vat_amount: vatAmount,
      vat_amount_sek: vatAmountSek,
      total,
      total_sek: totalSek,
      paid_amount: paidPrivately ? total : 0,
      remaining_amount: paidPrivately ? 0 : total,
      // The out-of-pocket date, else the invoice date: the same date the
      // utlägg verifikat and the payment row carry (one affärshändelse).
      paid_at: paidPrivately ? `${body.payment_date ?? body.invoice_date}T12:00:00.000Z` : null,
      notes: body.notes || null,
      // Display-only öresavrundning override; null = off.
      ore_rounding: body.ore_rounding ?? null,
      default_dimensions: defaultDimensions,
    })
    .select()
    .single(),
  // A self-billing invoice gets its number from the insert, so nothing but its
  // draft tells the same request sent twice from two invoices: without one the
  // refusal stands, and no second document is issued.
  async () => !selfBilled || options.selfBillingDraftId !== undefined)
  if (!inserted.drawn) {
    log.error('arrival number generation failed', (inserted.error as Error | null) ?? new Error('null arrival_number'))
    return {
      ok: false,
      code: 'SI_CREATE_FAILED',
      details: {
        reason: inserted.error ? getUserErrorMessage(inserted.error) : 'no arrival number',
        step: 'arrival_number',
      },
    }
  }
  const { data: invoice, error: invoiceError } = inserted

  if (invoiceError || !invoice) {
    return duplicateOrInsertFailure(ctx, body, invoiceError)
  }

  const invoiceId = invoice.id as string
  // The invoice as the answer names it, should it have to stay.
  const leftBehind: KeptInvoice = { id: invoiceId, number: invoice.supplier_invoice_number as string | null, selfBilled, paidPrivately }
  // Nothing is booked: the invoice goes and the failure is the answer, or it
  // could not be deleted and is named.
  const takenOut = async (reason: string, failure: CreateSupplierInvoiceFailure, kept = leftBehind): Promise<CreateSupplierInvoiceFailure> => {
    if (await hardDeleteSupplierInvoice(supabase, companyId, invoiceId, log, reason)) return failure
    // An utlägg's own refusal (its accounts, its fiscal year, a claim that is kept) keeps its code and sentence, and
    // names the invoice in details only. SI_CREATE_FAILED says that there is no invoice: the kept answer replaces it.
    if (paidPrivately) {
      const { code, details } = failure.error ? extractBookkeepingDetails(failure.error) : failure
      const answer = code === 'SI_CREATE_FAILED' ? keptInvoiceAnswer(kept) : { ...failure, error: undefined, code }
      return { ...answer, details: { ...(details as Record<string, unknown> | undefined), supplier_invoice_id: invoiceId } }
    }
    return (await keptInvoiceFailure(ctx, 'standing', kept, copyUnderlag ? documentId : null)) ?? failure
  }
  // A row that deducts all of its moms leaves reverse_charge_deduction_share
  // out (the column's NULL): an insert names the column only when a share
  // is stored, so a release whose migration is still on its way registers
  // every other invoice as before.
  const itemInserts = items.map(({ reverse_charge_deduction_share: share, ...item }) => ({
    supplier_invoice_id: invoiceId,
    ...item,
    ...(share != null ? { reverse_charge_deduction_share: share } : {}),
  }))
  const { data: insertedItems, error: itemsError } = await supabase
    .from('supplier_invoice_items')
    .insert(itemInserts)
    .select('id, sort_order')
  if (itemsError) {
    // Nothing is booked yet: remove the parent instead of leaving an orphan.
    return takenOut('items_insert', {
      ok: false,
      code: 'SI_CREATE_FAILED',
      details: { reason: getUserErrorMessage(itemsError), step: 'items_insert' },
    }, { ...leftBehind, withoutRows: true })
  }

  let registrationJournalEntryId: string | null = null
  let paymentJournalEntryId: string | null = null
  let expenseClaim: CreatedSupplierInvoice['expenseClaim'] = null

  if (paidPrivately && entityType && claimLiabilityAccount) {
    // The invoice IS an utlägg registration with the supplier invoice as its
    // underlag: the same writer as the Underlag pane posts the verifikat and
    // the expense_claims row, with the invoice's full kontering as the
    // lines, regardless of accounting_method. The person then shows up under
    // "Betala ut utlägg" and the bank matcher closes the debt.
    let claimResult: Awaited<ReturnType<typeof registerExpenseClaim>>
    try {
      claimResult = await registerExpenseClaim(
        supabase,
        companyId,
        userId,
        await privatelyPaidClaimInput(supabase, companyId, {
          header: invoice as SupplierInvoice,
          items,
          supplierType: supplier.supplier_type as string,
          entityType,
          liabilityAccount: claimLiabilityAccount,
          body,
          description: buildSupplierDescription(
            'Faktura',
            invoice.supplier_invoice_number as string,
            supplier.name as string,
            `(ankomstnr ${invoice.arrival_number})`,
          ),
          expenseDate: privatePurchaseDate(invoice as SupplierInvoice),
          currency: fx.rate.currency,
          exchangeRate: fx.rate.exchangeRate,
          reverseCharge,
          total,
          vatAmount,
          documentId,
          inboxItemId: inboxItem?.id,
        }),
      )
    } catch (err) {
      // The claims service removes its own claim row before rethrowing; the
      // invoice row is ours to remove.
      if (isBookkeepingError(err)) return takenOut('expense_claim', { ok: false, code: 'SI_CREATE_FAILED', error: err })
      log.error('failed to book privately paid supplier invoice as utlägg', err as Error, { invoiceId })
      return takenOut('expense_claim', {
        ok: false,
        code: 'SI_CREATE_FAILED',
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown', step: 'expense_claim' },
      })
    }

    if (!('claim' in claimResult)) {
      if (claimResult.code === 'LINK_WRITE_FAILED') {
        // The verifikat is posted and immutable: deleting the invoice now
        // would orphan it. Keep both rows and surface the desync loudly.
        log.error('expense claim posted but could not be linked', new Error(claimResult.detail ?? claimResult.code), {
          invoiceId,
        })
        return {
          ok: false,
          code: 'EXPENSE_CLAIM_LINK_FAILED',
          details: { reason: claimResult.detail ?? claimResult.code, step: 'expense_claim_link', supplier_invoice_id: invoiceId },
        }
      }
      const failure = privatelyPaidClaimFailure(claimResult, body.invoice_date)
      if (failure.code === 'SI_CREATE_FAILED') {
        log.error('expense claim registration failed', new Error(claimResult.detail ?? claimResult.code), { invoiceId })
      }
      return takenOut('expense_claim', failure)
    }

    const claim = claimResult.claim
    expenseClaim = { id: claim.id, claimant_name: claim.claimant_name, liability_account: claim.liability_account }
    if (claim.journal_entry_id) {
      paymentJournalEntryId = claim.journal_entry_id
      await supabase
        .from('supplier_invoices')
        .update({ payment_journal_entry_id: claim.journal_entry_id })
        .eq('id', invoiceId)
        .eq('company_id', companyId)
      // Mirror the payment in supplier_invoice_payments so AR/AP and
      // payment-history queries stay consistent with the mark-paid path.
      const recorded = await recordSupplierInvoicePaymentRow(supabase, {
        userId,
        companyId,
        invoice: { id: invoiceId, currency: invoice.currency, paid_amount: 0 },
        // The out-of-pocket date may differ from the receipt date.
        paymentDate: body.payment_date ?? invoice.invoice_date,
        newPaidAmount: total,
        journalEntryId: claim.journal_entry_id,
        notes: `Utlägg, betalat privat av ${claim.claimant_name}`,
        // Registered as paid privately in the same act that booked the claim.
        linkBasis: { basis: 'user_created' },
      })
      if (!recorded.ok) {
        // The claim's verifikat is the payment and it stands; the row is what
        // the reversal and the kontantmetod cut-off read, so it must be seen.
        log.error('privately paid invoice: payment row not written', new Error(recorded.error), { invoiceId })
      }
    }
    if (!claimResult.ok) {
      // Invoice, claim and verifikat all stand, tied to each other above;
      // only the underlag is not theirs. Never "could not be created", which
      // invites a second one.
      log.error('expense claim posted but its inbox item was not settled', new Error(claimResult.detail ?? claimResult.code), {
        invoiceId,
      })
      return {
        ok: false,
        code: 'VOUCHER_POSTED_NOT_LINKED',
        details: { journal_entry_id: claim.journal_entry_id, supplier_invoice_id: invoiceId, step: 'expense_claim' },
      }
    }
    if (inboxItem) {
      // registerExpenseClaim stamped created_journal_entry_id (which marks
      // the item processed); the invoice link is ours.
      await supabase
        .from('invoice_inbox_items')
        .update({ created_supplier_invoice_id: invoiceId })
        .eq('id', inboxItem.id)
        .eq('company_id', companyId)
      await rejectSupersededInboxConversions(supabase, companyId, inboxItem.id, invoiceId)
    }
  } else if (booksOnRegistration) {
    // Faktureringsmetoden: the registration verifikat (debit expense +
    // 2641 / credit 2440) is posted with the row. Kontantmetoden books at
    // payment and defer_invoice_booking (#967) books through the explicit
    // Bokför step, so neither posts here; an EU goods acquisition under
    // kontantmetoden does (ML 7 kap. 26 §, supplierInvoiceBookingMoment).
    let entryId: string | null = null
    try {
      const journalEntry = await createSupplierInvoiceRegistrationEntry(
        supabase,
        companyId,
        userId,
        invoice as SupplierInvoice,
        itemInserts as unknown as SupplierInvoiceItem[],
        supplier.supplier_type as string,
        supplier.name as string,
        // The posting port's event, while POSTING_EVENTS is on: the person
        // (or the approved operation) registered the invoice.
        () => ({ linkBasis: linkBasisColumns('user_created') }),
      )
      if (!journalEntry) {
        // Returned null ONLY when no fiscal period covers invoice_date, before
        // anything was posted. A row without its registration verifikat
        // would understate 2440 and 2641, so remove it.
        return await takenOut('no_fiscal_period', { ok: false, code: 'SI_CREATE_NO_FISCAL_PERIOD', details: { invoice_date: body.invoice_date } })
      }
      entryId = journalEntry.id
    } catch (err) {
      const undone = await undoFailedRegistration(ctx, invoiceId, registrationDate, 'registration_journal_entry')
      const kept = await keptInvoiceFailure(ctx, undone, leftBehind, copyUnderlag ? documentId : null)
      if (kept) {
        log.error('registration failed and could not be undone; the invoice is kept', err as Error, { invoiceId })
        return kept
      }
      if (isBookkeepingError(err)) return { ok: false, code: 'SI_CREATE_FAILED', error: err }
      log.error('failed to create registration journal entry', err as Error, { invoiceId })
      return {
        ok: false,
        code: 'SI_CREATE_FAILED',
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown', step: 'registration_journal_entry' },
      }
    }

    // On the dates it was booked by only: with one of them edited meanwhile
    // the invoice and its verifikat would be on different days.
    const link = supabase
      .from('supplier_invoices')
      .update({ registration_journal_entry_id: entryId })
      .eq('id', invoiceId)
      .eq('company_id', companyId)
      .eq('invoice_date', invoice.invoice_date as string)
    const { data: linked, error: linkError } = await (invoice.delivery_date
      ? link.eq('delivery_date', invoice.delivery_date as string)
      : link.is('delivery_date', null)
    ).select('id')
    if (linkError || linked?.length === 0) {
      // The verifikat is posted but the invoice does not point at it. Storno
      // it and retire the row, so the books never carry a registration the
      // invoice cannot see.
      log.error('registration entry posted but the invoice could not be linked', linkError ?? undefined, {
        invoiceId,
        journalEntryId: entryId,
      })
      const undone = await undoFailedRegistration(ctx, invoiceId, registrationDate, 'registration_journal_entry_link', { knownEntryId: entryId })
      return await keptInvoiceFailure(ctx, undone, leftBehind, copyUnderlag ? documentId : null)
        ?? { ok: false, code: 'SI_CREATE_FAILED', details: { step: 'registration_journal_entry_link' } }
    }
    registrationJournalEntryId = entryId

    if (hasAccrualItems) {
      // The registration entry is committed (immutable): a schedule failure
      // must not roll the invoice back. Warn and let the user retry from
      // the periodiseringar page.
      const idBySortOrder = new Map(
        ((insertedItems ?? []) as Array<{ id: string; sort_order: number }>).map((row) => [row.sort_order, row.id]),
      )
      const itemsWithIds = items.map((item) => ({ ...item, id: idBySortOrder.get(item.sort_order) ?? null }))
      const scheduleResult = await createSchedulesForSupplierInvoice(
        supabase,
        companyId,
        userId,
        invoice as SupplierInvoice,
        itemsWithIds as unknown as SupplierInvoiceItem[],
        entryId,
      )
      if (scheduleResult.failed > 0) warnings.push({ ...ACCRUAL_SCHEDULE_FAILED_WARNING })
      if ((scheduleResult.releasesFailed ?? 0) > 0) warnings.push({ ...ACCRUAL_RELEASE_FAILED_WARNING })
    }
  }

  // The utlägg path links the document inside registerExpenseClaim.
  const primaryJournalEntryId = paymentJournalEntryId || registrationJournalEntryId
  // A released underlag the old verifikat keeps: the invoice's own copy, on
  // its verifikat now or anchored by its booking later.
  let copiedDocumentId: string | null = null
  if (documentId && copyUnderlag && !paidPrivately) {
    try {
      copiedDocumentId = await copyReleasedUnderlag(supabase, companyId, userId, {
        sourceDocumentId: documentId,
        supplierInvoiceId: invoiceId,
        journalEntryId: primaryJournalEntryId,
      })
    } catch (err) {
      log.warn('supplier invoice got no copy of its released underlag', {
        documentId,
        journalEntryId: primaryJournalEntryId,
        error: err instanceof Error ? err.message : String(err),
      })
      warnings.push({ ...RELEASED_UNDERLAG_COPY_FAILED_WARNING })
    }
  } else if (documentId && primaryJournalEntryId && !paidPrivately) {
    try {
      // The verifikat was booked from this document.
      await linkToJournalEntry(supabase, companyId, documentId, primaryJournalEntryId, linkBasisColumns('user_created'))
    } catch (err) {
      log.warn('supplier invoice document could not be linked to journal entry', {
        documentId,
        journalEntryId: primaryJournalEntryId,
        error: err instanceof Error ? err.message : String(err),
      })
      warnings.push({
        code: 'DOCUMENT_LINK_FAILED',
        message_sv: 'Fakturan registrerades, men underlaget saknas på verifikatet. Öppna verifikatet och bifoga underlaget där.',
        message_en: 'The invoice was registered, but the document is missing from the verifikat. Open the verifikat and attach the document there.',
      })
    }
  }

  // The self-billing invoice's document: made from the stored row (its
  // number came from the insert) and archived as the verifikat's underlag.
  let selfBillingDocumentId: string | null = null
  if (selfBilled && selfBillingSnapshot) {
    selfBillingDocumentId = await archiveSelfBillingDocument(ctx, {
      supplierInvoiceId: invoiceId,
      invoice: {
        supplier_invoice_number: invoice.supplier_invoice_number as string | null,
        invoice_date: invoice.invoice_date as string,
        due_date: invoice.due_date as string,
        delivery_date: (invoice.delivery_date as string | null) ?? null,
        currency: invoice.currency as string,
        subtotal,
        vat_amount: vatAmount,
        total,
        is_credit_note: false,
      },
      items,
      snapshot: selfBillingSnapshot,
      journalEntryId: registrationJournalEntryId,
    })
    if (!selfBillingDocumentId) warnings.push({ ...SELF_BILL_DOCUMENT_ARCHIVE_FAILED_WARNING })
  }

  const registered = {
    ...invoice,
    registration_journal_entry_id: registrationJournalEntryId,
    payment_journal_entry_id: paymentJournalEntryId ?? invoice.payment_journal_entry_id ?? null,
    ...(selfBillingDocumentId ? { document_id: selfBillingDocumentId } : {}),
    ...(copiedDocumentId ? { document_id: copiedDocumentId } : {}),
  } as SupplierInvoice & Record<string, unknown>

  try {
    await eventBus.emit({
      type: 'supplier_invoice.registered',
      payload: { supplierInvoice: registered, companyId, userId },
    })
    if (paidPrivately) {
      await eventBus.emit({
        type: 'supplier_invoice.paid',
        payload: { supplierInvoice: registered, paymentAmount: total, companyId, userId },
      })
    }
  } catch (err) {
    log.warn('supplier_invoice.registered event emission failed', err as Error)
  }

  if (extractionSnapshot) {
    // The guards this registration ran: the underlag unbooked and its document
    // free, the period open when a verifikat was posted now, the payee
    // compared with the supplier card, and the representation VAT cap.
    const payeeWarning = warnings.find((w) => w.code === 'SUPPLIER_PAYEE_CHANGED' || w.code === 'SUPPLIER_PAYEE_NEW')
    const checks: DecisionCheck[] = [
      passed('already_booked'),
      ...(documentId ? [passed('document_reuse')] : []),
      ...(booksOnRegistration || paidPrivately ? [passed('period_lock')] : []),
      // Neither an alert nor a card that may be filled in: the two could not be compared, so no check is recorded.
      ...(payeeWarning ? [warned('payee_alert', payeeWarning.code)] : payeeAssessment.alert || payeeAssessment.backfill ? [passed('payee_alert')] : []),
      ...(warnings.some((w) => w.code === 'REPRESENTATION_VAT_CAP') ? [warned('representation_vat_cap', 'REPRESENTATION_VAT_CAP')] : []),
    ]
    await recordInboxDecision(extractionSnapshot, {
      supplier_invoice_id: invoiceId,
      journal_entry_id: primaryJournalEntryId,
      fields: {
        supplier_name: (supplier.name as string | null) ?? null,
        supplier_org_number: (supplier.org_number as string | null) ?? null,
        invoice_number: body.supplier_invoice_number ?? null,
        invoice_date: body.invoice_date,
        due_date: dueDate,
        payment_reference: body.payment_reference ?? null,
        currency: (invoice.currency as string | null) ?? null,
        total,
        vat_amount: vatAmount,
        accounts: resultAccounts(items.map((line) => line.account_number)),
      },
      lines: await loadEntryLines(supabase, companyId, primaryJournalEntryId),
    }, userId, checks)
  }

  return {
    ok: true,
    dryRun: false,
    invoice: registered,
    items: items.map((item) => ({ supplier_invoice_id: invoiceId, ...item })),
    registrationJournalEntryId,
    paymentJournalEntryId,
    expenseClaim,
    warnings,
  }
}

/** Who an owner's or member's purchase is owed to: the typed name, or the form's noun. */
const privateClaimantName = (body: CreateSupplierInvoiceInput, entityType: EntityType): string =>
  body.claimant_name?.trim() || ownerFallbackName(entityType)

/**
 * What the utlägg writer gets for an invoice a person paid: the commit hands
 * it to registerExpenseClaim and the dry run to planExpenseClaim, so the
 * preview is the kontering the commit posts. `header` is the inserted row on
 * the commit and the would-be row in a dry run.
 */
async function privatelyPaidClaimInput(
  supabase: SupabaseClient,
  companyId: string,
  args: {
    header: SupplierInvoice
    items: ComputedSupplierInvoiceItem[]
    supplierType: string
    entityType: EntityType
    /** The account the person is owed on (readClaimantLiabilityAccount). */
    liabilityAccount: string
    body: CreateSupplierInvoiceInput
    description: string
    expenseDate: string
    currency: string
    exchangeRate: number | null
    reverseCharge: boolean
    total: number
    vatAmount: number
    documentId: string | null
    inboxItemId: string | undefined
  },
): Promise<RegisterExpenseClaimInput> {
  const items = args.items as unknown as SupplierInvoiceItem[]
  return {
    description: args.description,
    expense_date: args.expenseDate,
    amount: args.total,
    vat_amount: args.vatAmount,
    currency: args.currency as Currency,
    exchange_rate: args.exchangeRate ?? undefined,
    expense_account: largestExpenseAccount(items),
    employee_id: args.body.employee_id ?? undefined,
    claimant_name: args.body.employee_id ? undefined : privateClaimantName(args.body, args.entityType),
    liability_account: args.liabilityAccount,
    document_id: args.documentId ?? undefined,
    inbox_item_id: args.inboxItemId,
    // A reverse-charge invoice paid by a person (an EU SaaS on the owner's
    // card, crm#1377) books the same fiktiv moms and basis pair as its
    // registration verifikat would: who paid does not change who reports
    // the moms.
    lines: buildSupplierInvoicePrivatelyPaidLines(args.header, items, args.liabilityAccount, args.description, {
      supplierType: args.supplierType,
      chartVatTreatments: args.reverseCharge ? await fetchChartVatTreatments(supabase, companyId) : undefined,
    }),
  }
}

/**
 * The date of the utlägg verifikat of a purchase a person paid: the invoice
 * date, except under a VAT registration in another country, whose return
 * takes it on the day its VAT is reported.
 */
const privatePurchaseDate = (invoice: SupplierInvoice): string =>
  invoice.vat_registration_id ? supplierInvoiceRegistrationDate(invoice, null) : invoice.invoice_date

/** The claims writer's refusal as this service answers it, on the commit and in a dry run. */
function privatelyPaidClaimFailure(
  failure: RegisterExpenseClaimFailure,
  invoiceDate: string,
): CreateSupplierInvoiceFailure {
  if (failure.code === 'FISCAL_PERIOD_NOT_FOUND') {
    return { ok: false, code: 'SI_CREATE_NO_FISCAL_PERIOD', details: { invoice_date: invoiceDate } }
  }
  if (failure.code === 'EMPLOYEE_NOT_FOUND') return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  // The pair guard in the claims writer: the other half of this purchase is booked already.
  if (failure.code === 'INBOX_ITEM_PAIR_BOOKED') {
    return { ok: false, code: 'INBOX_ITEM_PAIR_ALREADY_BOOKED', details: { reason: failure.detail ?? failure.code } }
  }
  // An earlier utlägg of the item stands unlinked: named, so it is linked or reversed rather than booked again.
  if (failure.code === 'VOUCHER_POSTED_NOT_LINKED') return { ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: failure.details }
  if (failure.code === 'LINE_ON_LIABILITY_ACCOUNT') {
    return { ok: false, code: 'EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT', details: { account: failure.account } }
  }
  // The claim is kept, and says itself how it is finished. Its verifikat names the claim, never this invoice.
  if (failure.code === 'KEPT_UNREAD') return { ok: false, code: 'EXPENSE_CLAIM_KEPT_UNREAD', details: { expense_claim_id: failure.claimId } }
  if (failure.code === 'INVALID_LINES') {
    return invalid('expense_claim_lines_invalid', { detail: failure.detail ?? null })
  }
  return { ok: false, code: 'SI_CREATE_FAILED', details: { reason: failure.code, step: 'expense_claim' } }
}

/**
 * The verifikat a registration would post, without posting it (crm#1536).
 * Built by what the commit posts through: the utlägg plan when a person paid
 * (planExpenseClaim, the read-only half of registerExpenseClaim), else the
 * registration builder when the invoice books now. Its accounts are then
 * judged as the engine judges them when it posts (findUnresolvableAccounts):
 * a BAS 2026 account merely absent from the chart passes, because the engine
 * adds it; a deactivated account or a number outside BAS refuses with the
 * AccountsNotInChartError the commit answers. Every refusal is the commit's
 * own. Null when the registration posts no verifikat (kontantmetoden,
 * defer_invoice_booking): the accounts are judged when the invoice is booked.
 * The inbox conversion's dry run (lib/operations/inbox-convert.ts) previews
 * its registration here too, over the row its commit inserts.
 */
export async function previewRegistrationVerifikat(
  ctx: CreateSupplierInvoiceContext,
  args: {
    header: SupplierInvoice
    items: ComputedSupplierInvoiceItem[]
    supplierType: string
    supplierName: string
    entityType: EntityType | null
    /** The account the person who paid is owed on; absent when the company paid. */
    claimLiabilityAccount?: string | null
    body: CreateSupplierInvoiceInput
    booksOnRegistration: boolean
    paidPrivately: boolean
    total: number
    vatAmount: number
    exchangeRate: number | null
    documentId: string | null
    inboxItemId: string | undefined
  },
): Promise<{ ok: true; verifikat: SupplierInvoicePreviewVerifikat | null } | CreateSupplierInvoiceFailure> {
  const { supabase, companyId } = ctx
  let entryDate: string
  let fiscalPeriodId: string
  let lines: CreateJournalEntryLineInput[]
  const step = args.paidPrivately ? 'expense_claim' : 'registration_journal_entry'
  try {
    if (args.paidPrivately && args.entityType && args.claimLiabilityAccount) {
      const input = await privatelyPaidClaimInput(supabase, companyId, {
        header: args.header,
        items: args.items,
        supplierType: args.supplierType,
        entityType: args.entityType,
        liabilityAccount: args.claimLiabilityAccount,
        body: args.body,
        description: buildSupplierDescription('Faktura', args.header.supplier_invoice_number, args.supplierName),
        expenseDate: privatePurchaseDate(args.header),
        currency: args.header.currency,
        exchangeRate: args.exchangeRate,
        reverseCharge: args.header.reverse_charge === true,
        total: args.total,
        vatAmount: args.vatAmount,
        documentId: args.documentId,
        inboxItemId: args.inboxItemId,
      })
      const planned = await planExpenseClaim(supabase, companyId, input, { dryRun: true })
      if (!planned.ok) return privatelyPaidClaimFailure(planned, args.body.invoice_date)
      entryDate = input.expense_date
      fiscalPeriodId = planned.plan.fiscalPeriodId
      lines = planned.plan.lines
    } else if (args.booksOnRegistration) {
      const input = await buildSupplierInvoiceRegistrationEntryInput(
        supabase,
        companyId,
        args.header,
        args.items as unknown as SupplierInvoiceItem[],
        args.supplierType,
        args.supplierName,
        fiscalPeriodForPreview,
      )
      if (!input) {
        return { ok: false, code: 'SI_CREATE_NO_FISCAL_PERIOD', details: { invoice_date: args.body.invoice_date } }
      }
      entryDate = input.entry_date
      fiscalPeriodId = input.fiscal_period_id
      lines = input.lines
    } else {
      return { ok: true, verifikat: null }
    }
  } catch (err) {
    if (isBookkeepingError(err)) return { ok: false, code: 'SI_CREATE_FAILED', error: err }
    ctx.log.error('supplier invoice dry run could not build the verifikat', err as Error)
    return {
      ok: false,
      code: 'SI_CREATE_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown', step },
    }
  }

  const unresolvable = await findUnresolvableAccounts(supabase, companyId, lines.map((l) => l.account_number))
  if (unresolvable.length > 0) {
    return { ok: false, code: 'SI_CREATE_FAILED', error: new AccountsNotInChartError(unresolvable) }
  }

  const opensYear = fiscalPeriodId ? null : await fiscalYearToOpen(supabase, companyId, entryDate)
  return {
    ok: true,
    verifikat: {
      entry_date: entryDate,
      ...(opensYear ? { opens_fiscal_year: opensYear } : {}),
      lines: lines.map((l) => ({
        account_number: l.account_number,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        // The approver sees the tags the verifikat will carry.
        ...(l.dimensions && Object.keys(l.dimensions).length > 0 ? { dimensions: l.dimensions } : {}),
      })),
      total_debit: sumOre(lines.map((l) => l.debit_amount)),
      total_credit: sumOre(lines.map((l) => l.credit_amount)),
    },
  }
}

/**
 * The insert failed. The unique index on (company_id, supplier_id,
 * supplier_invoice_number) gets its own code with the existing row
 * (readDuplicateNumberHolder: its payment, its verifikat, and its credit note
 * when it was credited), so the dashboard can offer "undo crediting" and an
 * agent can fetch the original.
 */
async function duplicateOrInsertFailure(
  ctx: CreateSupplierInvoiceContext,
  body: CreateSupplierInvoiceInput,
  invoiceError: unknown,
): Promise<CreateSupplierInvoiceFailure> {
  const { supabase, companyId, log } = ctx
  const pgErr = invoiceError as { code?: string; message?: string } | null
  const isDuplicateNumber =
    pgErr?.code === '23505' && (pgErr.message || '').includes('idx_supplier_invoices_company_supplier_number')

  // The draft was issued already (a retried claim, #4105): the INSERT that
  // would have drawn a second number failed whole, so nothing was spent.
  if (pgErr?.code === '23505' && (pgErr.message || '').includes('idx_supplier_invoices_self_billing_draft')) {
    return { ok: false, code: 'SI_SELF_BILL_DRAFT_ALREADY_ISSUED' }
  }

  // A self-billing invoice brings no number of its own: a clash on the
  // series-assigned one is a failure, not a duplicate of the caller's.
  if (!isDuplicateNumber || !body.supplier_invoice_number) {
    log.error('supplier invoice insert failed', invoiceError as Error, { pgCode: pgErr?.code })
    return {
      ok: false,
      code: 'SI_CREATE_FAILED',
      details: { reason: getUserErrorMessage(invoiceError) || 'unknown', pg_code: pgErr?.code },
    }
  }

  return {
    ok: false,
    code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER',
    details: {
      supplier_id: body.supplier_id,
      supplier_invoice_number: body.supplier_invoice_number,
      existing: await readDuplicateNumberHolder(supabase, companyId, body.supplier_id, body.supplier_invoice_number),
    },
  }
}

/**
 * The answer for an invoice that undoFailedRegistration left in the register,
 * booked or not (keptInvoiceAnswer); null when it is gone or reversed.
 *
 * A released underlag stays on the credited verifikat, so the kept invoice
 * gets a copy of its own: without it neither Bokför nor the nightly sweep has
 * a document to put on the new verifikat. One without rows is never booked,
 * and gets none. Best effort, the answer is about the registration.
 */
export async function keptInvoiceFailure(
  ctx: CreateSupplierInvoiceContext,
  undone: Awaited<ReturnType<typeof undoFailedRegistration>>,
  kept: KeptInvoice,
  releasedDocumentId: string | null | undefined,
) {
  if (undone !== 'unread' && undone !== 'standing') return null
  if (releasedDocumentId && !kept.withoutRows) {
    try {
      await copyReleasedUnderlag(ctx.supabase, ctx.companyId, ctx.userId, {
        sourceDocumentId: releasedDocumentId, supplierInvoiceId: kept.id, journalEntryId: null,
      })
    } catch (err) {
      ctx.log.warn('kept supplier invoice got no copy of its released underlag', {
        documentId: releasedDocumentId,
        invoiceId: kept.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return keptInvoiceAnswer(kept)
}

/**
 * Remove an invoice that never reached the books (no verifikat exists). False
 * when it is still there: the delete was refused, or it took no row, which row
 * security answers without an error once the person has made another company
 * active in another tab.
 */
export async function hardDeleteSupplierInvoice(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  log: Logger,
  reason: string,
): Promise<boolean> {
  // Its rows go with it (ON DELETE CASCADE): a refused delete keeps them.
  const { data: deleted, error } = await supabase
    .from('supplier_invoices')
    .delete()
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .select('id')
  if (error || deleted?.length === 0) {
    log.error('supplier invoice rollback failed, orphan row', error ?? undefined, { invoiceId, rollbackReason: reason })
    return false
  }
  log.warn('supplier invoice rolled back (nothing was booked)', { invoiceId, rollbackReason: reason })
  return true
}

/**
 * Undo a registration whose booking step failed. What is right depends on
 * whether the verifikat reached the books, so ask the books instead of
 * guessing: a posted registration entry is stornoed and the invoice is kept
 * as `reversed` (BFL 5 kap 5 §: the pair stays visible), otherwise nothing
 * was booked and the row is removed. The earlier copies guessed in opposite
 * directions: one always deleted (orphaning a posted verifikat), the other
 * always soft-marked without a storno (leaving a live verifikat behind a
 * `reversed` invoice). The answer says what became of the invoice: 'unread'
 * when the books could not be asked, so it is kept as it was written and the
 * caller says so, and 'standing' when the storno failed, or the invoice could
 * not be marked after it, so it is kept for whoever reconciles the two, or
 * when an unbooked invoice could not be deleted.
 */
export async function undoFailedRegistration(
  ctx: CreateSupplierInvoiceContext,
  invoiceId: string,
  /** The registration verifikat's own date: the storno is dated on it. */
  registrationDate: string,
  reason: string,
  options: {
    knownEntryId?: string
    /** How the caller takes the unbooked invoice out again, when more than its row is undone. False when it is still there. */
    remove?: () => Promise<boolean>
  } = {},
): Promise<'removed' | 'reversed' | 'standing' | 'unread'> {
  const { supabase, companyId, userId, log } = ctx
  let entryId = options.knownEntryId ?? null
  if (!entryId) {
    const { data: posted, error: postedError } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('company_id', companyId)
      .eq('source_type', 'supplier_invoice_registered')
      .eq('source_id', invoiceId)
      .eq('status', 'posted')
      .limit(1)
      .maybeSingle()
    if (postedError) {
      // Whether the verifikat reached the books is not known. Deleting the
      // invoice could leave a posted verifikat with no invoice behind it, so
      // the row stays: Bokför finds a standing verifikat or books one, and a
      // delete is refused while one stands.
      log.error('registration entry lookup failed during rollback, invoice kept', postedError, {
        invoiceId,
        rollbackReason: reason,
      })
      return 'unread'
    }
    entryId = (posted?.id as string | undefined) ?? null
  }

  if (!entryId) {
    const removed = await (options.remove?.() ?? hardDeleteSupplierInvoice(supabase, companyId, invoiceId, log, reason))
    return removed ? 'removed' : 'standing'
  }

  try {
    // Through the posting port: while POSTING_EVENTS is on, the storno
    // records ledger.storno of the invoice (system_derived: no one chose it).
    await postingPort.reverseJournalEntry({
      supabase,
      companyId,
      userId,
      entryId,
      reversalDate: registrationDate,
      event: () => supplierInvoiceStornoBusinessEvent(invoiceId, todayIsoStockholm(), linkBasisColumns('system_derived')),
      role: 'reversal',
    })
  } catch (err) {
    // The storno can land and its answer be lost: then the verifikat is
    // reversed, and the invoice is retired below as after any storno.
    if ((await readOrphanOutcome(supabase, companyId, entryId)) === 'stands') {
      // The verifikat is still live. Marking the invoice `reversed` now would
      // hide a booked registration behind a retired invoice, so the invoice
      // stays as it is and points at its verifikat for whoever reconciles it.
      log.error('storno of the registration entry failed, manual reconciliation required', err as Error, {
        invoiceId,
        journalEntryId: entryId,
      })
      await supabase
        .from('supplier_invoices')
        .update({ registration_journal_entry_id: entryId })
        .eq('id', invoiceId)
        .eq('company_id', companyId)
      return 'standing'
    }
    log.warn('storno of the registration entry landed although it threw', { invoiceId, journalEntryId: entryId })
  }
  // No row marked is an invoice that stands (hardDeleteSupplierInvoice says when).
  const { data: marked, error } = await supabase
    .from('supplier_invoices')
    .update({ status: 'reversed', reversed_at: new Date().toISOString() })
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .select('id')
  if (error || marked?.length === 0) {
    log.error('supplier invoice soft-rollback failed, manual reconciliation required', error ?? undefined, {
      invoiceId,
      rollbackReason: reason,
    })
    return 'standing'
  }
  log.warn('supplier invoice rolled back (status=reversed)', { invoiceId, rollbackReason: reason })
  return 'reversed'
}
