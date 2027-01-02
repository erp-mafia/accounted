/**
 * Turn an invoice-inbox item into a registered supplier invoice (the
 * "Skapa leverantörsfaktura" of the Underlag inbox). One implementation
 * behind the invoice-inbox extension route
 * (POST /api/extensions/ext/invoice-inbox/items/:id/convert), the v1
 * operation inbox-items.convert-to-supplier-invoice
 * (lib/operations/inbox-items.ts) and the approval of a staged conversion
 * (gnubok_create_supplier_invoice_from_inbox, stagedConversion below), so
 * all three apply the same rules, keep the same notes and emit the same
 * events:
 *
 *   - the item and the supplier must belong to the company; an item already
 *     converted is refused, and so is one a live verifikat books already,
 *     when the conversion would post a verifikat of its own: the second
 *     booking of the purchase (lib/documents/inbox-item-claim.ts). An item
 *     whose invoice was credited, or whose verifikat books nothing any more,
 *     is released: it is registered again, the new invoice takes its
 *     pointer, and a document the old verifikat keeps goes onto the new
 *     registration as a byte-identical copy
 *     (lib/supplier-invoices/released-underlag.ts). A
 *     conversion that posts nothing passes: a company fills its reskontra that
 *     way and settles the invoice against the verifikat. The next step reads
 *     no hold, so a deferring company's Bokför, or a bank match the duplicate
 *     check lets through, can still book the purchase a second time;
 *   - a credit note, or a total below zero, is refused (issue #2980): it
 *     credits the invoice it references (lib/supplier-invoices/credit.ts), it
 *     is never a payable of its own, and the refusal says which invoice that is;
 *   - särskild löneskatt only on 741x pension lines and never with
 *     periodisering; periodisering never with reverse charge and only under
 *     faktureringsmetoden. The v1 door (statedPeriodDefault) gives a line
 *     whose caller sent none of its periodisering fields the one the
 *     reading's stated period gives it (lib/operations/stated-period-defaults.ts);
 *     the editor's door and an approval register the lines as they come;
 *   - reverse charge follows createSupplierInvoice's rules, imported from
 *     lib/supplier-invoices/create.ts: a foreign supplier defaults to it,
 *     vat_treatment follows the flag, every line carries rate 0 and the
 *     payable is the net (omvänd skattskyldighet, ML 16 kap 6-16 §§);
 *   - a purchase reported under a VAT registration in another country
 *     (vat_registration_id) takes that registration's rates and accounts and
 *     none of the Swedish VAT rules (lib/supplier-invoices/vat-registration.ts);
 *   - a non-SEK invoice gets Riksbanken's rate for the invoice date unless a
 *     rate is given, and is refused when none can be had (never a NULL rate);
 *   - a company that is not VAT-registered books each line's VAT as part of
 *     its cost: 0 % on the line, nothing on 2641, the full total on 2440;
 *   - the item's document becomes the supplier invoice's underlag, and the
 *     registration verifikat's when one is booked (BFL 5 kap 6 §);
 *   - the invoice's default_dimensions (else the supplier's) and each line's
 *     dimensions are stored on the invoice and its items, the same columns the MCP door
 *     (create_supplier_invoice_from_inbox) writes, so the registration
 *     verifikat, its periodisering and the later payment carry the tags;
 *   - the item is claimed for the new invoice once its rows are written,
 *     before a verifikat is posted, and only while it names no supplier
 *     invoice (or still the credited one it is registered again from): of
 *     this and an attach of its document to a registered invoice
 *     (lib/supplier-invoices/attach-underlag.ts) or a second conversion at
 *     the same instant, one wins and the other is refused as already
 *     converted, its invoice taken out again. An invoice that stays without
 *     its item, or without its rows, is named as one to delete, never to book
 *     (lib/supplier-invoices/kept-invoice.ts);
 *   - a company that books on issue gets the registration verifikat through
 *     the engine at once; if that fails the invoice is removed again and the
 *     item given back, so it is never marked converted against an unbooked
 *     invoice. When a verifikat was posted all the same it is stornoed, the
 *     invoice stays as reversed and the item is given back. When the storno
 *     or the delete fails or the books cannot be read, the invoice keeps the
 *     item and the answer names it (SI_CREATE_KEPT_UNBOOKED);
 *   - a duplicate supplier invoice number answers the existing invoice.
 *
 * A dry run resolves the item, the supplier, the rules and the rate, and
 * computes the invoice (withVerifikat: and the registration verifikat the
 * commit would post); it allocates no ankomstnummer and writes no invoice,
 * verifikat or supplier payment details. A refusal writes none of them either.
 */
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { insertWithArrivalNumber } from '@/lib/supplier-invoices/arrival-number'
import { resolveSupplierInvoiceDueDate } from '@/lib/supplier-invoices/due-date'
import type { z } from 'zod'
import type { CoreEvent } from '@/lib/events/types'
import { eventBus } from '@/lib/events'
import { removeCopiesOfBooked } from '@/lib/operations/inbox-copy'
import { backfillSupplierPaymentDetails, inboxStatedPaymentDetails } from '@/lib/supplier-invoices/payment-details-backfill'
import { assessRegisteredPayee, payeeAlertWarning } from '@/lib/payments/payee-registration'
import { isSlpPensionAccount } from '@/lib/bookkeeping/slp-lines'
import {
  resolveSupplierInvoiceExchangeRate,
  supplierInvoiceSekAmounts,
} from '@/lib/currency/supplier-invoice-rate'
import {
  defaultVatRateForTreatment,
  normalizeVatRateToDecimal,
  normalizeVatRateToFraction,
  treatmentDeductsInputVat,
} from '@/lib/vat/supplier-invoice-line-checks'
import { allocateDocumentVat } from '@/lib/vat/document-vat'
import { rateForStoredRowVat, reverseChargeDeductionShareOf } from '@/lib/bookkeeping/supplier-invoice-registration-lines'
import { isValidBalanceAccount, suggestExpenseBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { netVat } from '@/lib/bookkeeping/gross-split'
import { multiplyOre, roundOre } from '@/lib/money'
import { renderChannelContextNotes } from '@/lib/documents/channel-context-notes'
import { booksInvoicesOnIssue, supplierInvoiceBooksOnRegistration, supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { foldSellerVatIntoCost, sellerVatAsCostNote, sellerVatIsCost } from '@/lib/bookkeeping/vat-registration'
import { createSupplierInvoiceRegistrationEntry } from '@/lib/bookkeeping/supplier-invoice-entries'
import {
  ACCRUAL_RELEASE_FAILED_WARNING,
  ACCRUAL_SCHEDULE_FAILED_WARNING,
  createSchedulesForSupplierInvoice,
} from '@/lib/bookkeeping/accruals/from-invoices'
import { assertAccruedCostLinesBookable } from '@/lib/bookkeeping/accruals/accrued-cost-guard'
import { invoiceAmountOfRows } from '@/lib/bookkeeping/accruals/stated-period'
import { isIsoDateShaped } from '@/lib/invariants/iso-date'
import {
  accrualSummary,
  statedPeriodDefaults,
  type AccrualSummary,
  type StatedPeriodSkipReason,
} from './stated-period-defaults'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { isSuppliersOwnCreditNumber } from '@/lib/supplier-invoices/credit-note'
import { isOwnCreditProposal, mayStandOnItsOwn } from '@/lib/supplier-invoices/credit-reading'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { findRegisteredCredits, type RegisteredCredit } from '@/lib/supplier-invoices/registered-credits'
import { ownCreditMoment } from '@/lib/invoices/supplier-credit-setoff/book'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { readDuplicateNumberHolder } from '@/lib/supplier-invoices/duplicate-lookup'
import { balanceAccountLineWarning } from '@/lib/supplier-invoices/balance-account-lines'
import { payableRowAccountRefusal } from '@/lib/supplier-invoices/payable-row-account'
import { coerceDimensionsBag } from '@/lib/bookkeeping/dimension-resolver'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import { invoiceDefaultDimensions } from '@/lib/suppliers/default-dimensions'
import { rejectSupersededInboxConversions } from '@/lib/pending-operations/supersede'
import { resolveRegistrationPurchase } from '@/lib/supplier-invoices/vat-registration'
import {
  hardDeleteSupplierInvoice,
  previewRegistrationVerifikat,
  resolveSupplierInvoiceReverseCharge,
  resolveSupplierInvoiceReverseChargeKind,
  reverseChargeAccountRefusal,
  reverseChargeDeductionRefusal,
  reverseChargeLineRateRefusal,
  supplierInvoicePayableTotal,
  keptInvoiceFailure,
  undoFailedRegistration,
  type ComputedSupplierInvoiceItem,
} from '@/lib/supplier-invoices/create'
import { keptInvoiceAnswer, type KeptInvoice } from '@/lib/supplier-invoices/kept-invoice'
import { loadEntryLines, recordInboxDecision, snapshotInboxExtraction } from '@/lib/suggestion-log/inbox'
import { passed, warned } from '@/lib/suggestion-log/checks'
import { resultAccounts } from '@/lib/suggestion-log/inbox-classify'
import type { InboxChannelContext, InvoiceInboxItem, SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'
import { refuseWhenPairBooked } from './inbox-pair-guard'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { bookingStateOfItem } from '@/lib/documents/inbox-item-claim'
import { INBOX_ITEM_DOCUMENT_HOLD, isOpenInboxItem, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import {
  RELEASED_UNDERLAG_COPY_FAILED_WARNING,
  copyReleasedUnderlag,
  releasedForRegistration,
} from '@/lib/supplier-invoices/released-underlag'
import {
  exceedsSupplierInvoiceTotalsTolerance,
  supplierInvoiceLinesInclVat,
  supplierInvoiceTotalsGap,
} from '@/lib/bookkeeping/supplier-invoice-line-totals'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'
import { SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS } from '@/types'

export type ConvertInboxItemInput = z.infer<typeof CreateSupplierInvoiceSchema>

type Failure = Extract<OperationOutcome<never>, { ok: false }>

export interface ConvertInboxItemResult {
  invoice: SupplierInvoice
  items: Array<Record<string, unknown>>
  registration_journal_entry_id: string | null
  inbox_item_id: string
  /** statedPeriodDefault: what the stated period gave the lines, and what it could not. */
  stated_period?: StatedPeriodOutcome
}

/** What statedPeriodDefault applied: the lines it gave a periodisering, and those whose months are closed. */
export interface StatedPeriodOutcome {
  accruals: AccrualSummary[]
  skipped: Array<{ line_number: number; reason: StatedPeriodSkipReason }>
}

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

/** A line's net as the invoice registers it: its amount, else quantity times price. */
/**
 * A document's reading (document_attachments.extracted_data), as the item's
 * read lets it stand in for an item without one of its own (getInboxItem).
 * Null when it cannot be read: a suggestion never stops a registration.
 */
async function documentReading(supabase: OperationContext['supabase'], companyId: string, documentId: string): Promise<unknown> {
  const { data, error } = await supabase
    .from('document_attachments')
    .select('extracted_data')
    .eq('id', documentId)
    .eq('company_id', companyId)
    .maybeSingle()
  // Unreadable, no period is suggested and the lines book as sent.
  if (error) return null
  return (data as { extracted_data?: unknown } | null)?.extracted_data ?? null
}

function convertLineTotal(line: ConvertInboxItemInput['items'][number]): number {
  return line.amount != null ? roundOre(line.amount) : multiplyOre(line.quantity ?? 1, line.unit_price ?? 0)
}

/** A staged conversion as the service takes it, or why it cannot be. */
export type StagedConversion =
  | { ok: true; inboxItemId: string; body: ConvertInboxItemInput; approvedTotal: number; ownCredit: boolean }
  /** `error` is said in the door's own words when there is no registered code, or the code's text says too little. */
  | { ok: false; code?: string; error?: string }

const finite = (raw: unknown): number | null => (typeof raw === 'number' && Number.isFinite(raw) ? raw : null)

/**
 * A staged line's periodisering: its three fields when they make one, null
 * when it carries none, undefined when they do not make one (a stale or
 * tampered op).
 */
function stagedAccrual(
  item: Record<string, unknown>,
): { accrual_period_start: string; accrual_period_end: string; accrual_balance_account: string } | null | undefined {
  const start = item.accrual_period_start
  const end = item.accrual_period_end
  const account = item.accrual_balance_account
  if (start == null && end == null && account == null) return null
  if (
    typeof start !== 'string' ||
    typeof end !== 'string' ||
    typeof account !== 'string' ||
    !isIsoDateShaped(start) ||
    !isIsoDateShaped(end) ||
    end < start ||
    !isValidBalanceAccount('expense', account)
  ) {
    return undefined
  }
  return { accrual_period_start: start, accrual_period_end: end, accrual_balance_account: account }
}

/**
 * What gnubok_create_supplier_invoice_from_inbox staged, as the input of the
 * one conversion. Staging read the document and priced the lines, and those
 * lines are what the approver saw, so they go in as they are: each with its
 * own VAT, and with its quantity and price when they make up its amount. A
 * stale or tampered op is refused here, before an ankomstnummer is drawn: a
 * field missing, an amount that is no number, a line with no account. Where
 * the staged treatment carries no seller VAT its lines carry none either,
 * whatever an op staged before the rule still says.
 */
export function stagedConversion(params: Record<string, unknown>): StagedConversion {
  const inboxItemId = params.inbox_item_id as string
  const supplierId = params.supplier_id as string
  const supplierInvoiceNumber = params.supplier_invoice_number
  const invoiceDate = params.invoice_date as string
  const dueDate = params.due_date as string | null | undefined
  const rawItems = (params.items as Array<Record<string, unknown>> | undefined) ?? []
  if (
    !inboxItemId ||
    !supplierId ||
    typeof supplierInvoiceNumber !== 'string' ||
    !supplierInvoiceNumber.trim() ||
    !invoiceDate ||
    !dueDate ||
    rawItems.length === 0
  ) {
    return {
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      error: 'inbox_item_id, supplier_id, supplier_invoice_number, invoice_date, due_date, and items are required',
    }
  }

  const total = finite(params.total)
  if (finite(params.subtotal) === null || finite(params.vat_amount) === null || total === null) {
    return { ok: false, error: 'subtotal, vat_amount, and total must be finite numbers' }
  }
  const stagedRate = params.exchange_rate ?? null
  if (stagedRate !== null && finite(stagedRate) === null) {
    return { ok: false, error: 'exchange_rate must be a finite number when provided' }
  }
  if (rawItems.some((item) => typeof item.account_number !== 'string' || !ACCOUNT_NUMBER_RE.test(item.account_number))) {
    return { ok: false, code: 'SI_CREATE_ITEM_ACCOUNT_MISSING' }
  }

  const kind = params.reverse_charge_kind ?? null
  if (kind !== null && !(SUPPLIER_INVOICE_REVERSE_CHARGE_KINDS as readonly unknown[]).includes(kind)) {
    return { ok: false, code: 'SI_CREATE_INVALID_INPUT', error: 'reverse_charge_kind must be eu_goods or eu_services' }
  }

  // The staged treatment is what the approver saw and the caller's word, as an
  // explicit reverse_charge flag is on the other doors, so the flag follows it.
  // An op without one gets the supplier's default.
  const treatment = typeof params.vat_treatment === 'string' && params.vat_treatment ? params.vat_treatment : undefined
  // Reported under a VAT registration in another country: the lines carry
  // that country's rates, and the conversion asks the registration again, so
  // a rate or an account it has lost since is refused at the approval.
  const registrationId = typeof params.vat_registration_id === 'string' && params.vat_registration_id ? params.vat_registration_id : null
  if (!registrationId && treatment === 'foreign_registration') {
    return { ok: false, code: 'SI_CREATE_INVALID_INPUT', error: 'vat_treatment foreign_registration needs a vat_registration_id' }
  }
  const reverseCharge = treatment === 'reverse_charge'
  const noSellerVat = !registrationId && (reverseCharge || !treatmentDeductsInputVat(treatment))
  const stagedRateOf = registrationId ? normalizeVatRateToFraction : normalizeVatRateToDecimal

  const items = rawItems.map((item, index) => {
    const lineTotal = finite(item.line_total) ?? 0
    const quantity = finite(item.quantity) ?? 1
    const unitPrice = finite(item.unit_price) ?? 0
    const reverseChargeRate = Number(item.reverse_charge_rate)
    // Begränsat avdrag under omvänd skattskyldighet, as staged: the share of
    // the line's self-assessed moms deducted (shareStagedReverseChargeLines).
    const deductionShare = finite(item.reverse_charge_deduction_share)
    return {
      description: String(item.description || `Position ${index + 1}`),
      ...(multiplyOre(quantity, unitPrice) === roundOre(lineTotal)
        ? { quantity, unit: (item.unit as string | undefined) ?? 'st', unit_price: unitPrice }
        : { amount: lineTotal }),
      account_number: item.account_number as string,
      // Percent-shaped rates (25) are snapped to the statutory set: rows staged
      // before issue #310 carry them, and one books 2500 % VAT downstream.
      vat_rate: noSellerVat || typeof item.vat_rate !== 'number' ? 0 : stagedRateOf(item.vat_rate),
      vat_amount: noSellerVat ? 0 : (finite(item.vat_amount) ?? 0),
      // Staged by the v1 door only, when its caller sent one (stagedConversionParams).
      ...(typeof item.vat_code === 'string' && item.vat_code ? { vat_code: item.vat_code } : {}),
      ...((registrationId ? reverseChargeRate > 0 && reverseChargeRate < 1 : reverseCharge && [0.06, 0.12, 0.25].includes(reverseChargeRate))
        ? { reverse_charge_rate: reverseChargeRate }
        : {}),
      ...((reverseCharge || registrationId) && deductionShare !== null && deductionShare >= 0 && deductionShare < 1
        ? { reverse_charge_deduction_share: deductionShare }
        : {}),
      apply_slp: item.apply_slp === true,
      dimensions: item.dimensions,
      // Periodisering as staged and shown (the underlag's period or the
      // caller's): two dates and a 17xx or 29xx account, or none.
      ...(stagedAccrual(item) ?? {}),
    }
  }) as ConvertInboxItemInput['items']
  if (rawItems.some((item) => stagedAccrual(item) === undefined)) {
    return {
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      error: 'a staged line carries a periodisering that is not two dates and a 17xx or 29xx account',
    }
  }

  return {
    ok: true,
    inboxItemId,
    approvedTotal: total,
    ownCredit: isOwnCreditProposal(params),
    body: {
      supplier_id: supplierId,
      supplier_invoice_number: supplierInvoiceNumber,
      invoice_date: invoiceDate,
      due_date: dueDate,
      ...(typeof params.delivery_date === 'string' && isIsoDateShaped(params.delivery_date)
        ? { delivery_date: params.delivery_date }
        : {}),
      currency: ((params.currency as string) || 'SEK') as ConvertInboxItemInput['currency'],
      exchange_rate: stagedRate === null ? undefined : (stagedRate as number),
      ...(registrationId
        ? {
            vat_registration_id: registrationId,
            registration_purchase: params.registration_purchase as ConvertInboxItemInput['registration_purchase'],
          }
        : treatment
          ? { vat_treatment: treatment as ConvertInboxItemInput['vat_treatment'], reverse_charge: reverseCharge }
          : {}),
      reverse_charge_kind: kind === null ? undefined : (kind as ConvertInboxItemInput['reverse_charge_kind']),
      payment_reference: typeof params.payment_reference === 'string' ? params.payment_reference.trim() || undefined : undefined,
      // Null is no notes staged: the item's channel context goes in, as on every door.
      notes: typeof params.notes === 'string' ? params.notes : undefined,
      // Resolved at staging; a bag that does not parse any more is none. Not
      // omitted: an omitted bag takes the supplier's default, and the approver
      // saw none.
      default_dimensions: (coerceDimensionsBag(params.default_dimensions) ?? {}) as ConvertInboxItemInput['default_dimensions'],
      items,
    },
  }
}

/**
 * The params the v1 door stages a conversion with (`?stage=true`,
 * inbox-items.convert-to-supplier-invoice's v1Stage), from its input and its
 * dry run's preview: the shape gnubok_create_supplier_invoice_from_inbox
 * stages, which stagedConversion above reads at approval. The lines go in as
 * the dry run priced them (each with its VAT, its periodisering and its
 * dimensions), so the approval registers what the approver saw: it applies
 * no stated period of its own and reads no vat_breakdown, the lines carry
 * both. The exchange rate is the caller's own, or none: the approval then
 * takes Riksbanken's rate for the invoice date as the direct call does, with
 * the day it was observed (exchange_rate_date). A key with nothing to say
 * (no kind, no periodisering, no VAT code) is left out, as the MCP tool
 * leaves it out, so a company rule reads the row as it reads that tool's.
 * Pure.
 */
export function stagedConversionParams(
  input: Record<string, unknown>,
  preview: Record<string, unknown>,
): Record<string, unknown> {
  const items = (Array.isArray(preview.items) ? preview.items : []) as Array<Partial<ComputedSupplierInvoiceItem>>
  const paymentReference = typeof input.payment_reference === 'string' ? input.payment_reference.trim() : ''
  return {
    inbox_item_id: preview.inbox_item_id,
    supplier_id: preview.supplier_id,
    // The underlag the registration takes, named as the MCP tool names it:
    // a company rule holds a row without one (supplier_invoice_operation_unfit).
    ...(typeof preview.document_id === 'string' && preview.document_id ? { document_id: preview.document_id } : {}),
    supplier_invoice_number: preview.supplier_invoice_number,
    invoice_date: preview.invoice_date,
    due_date: preview.due_date,
    ...(typeof input.delivery_date === 'string' && input.delivery_date ? { delivery_date: input.delivery_date } : {}),
    currency: preview.currency,
    exchange_rate: typeof input.exchange_rate === 'number' ? input.exchange_rate : null,
    vat_treatment: preview.vat_treatment,
    ...(preview.vat_registration_id
      ? { vat_registration_id: preview.vat_registration_id, registration_purchase: preview.registration_purchase }
      : {}),
    ...(preview.reverse_charge_kind ? { reverse_charge_kind: preview.reverse_charge_kind } : {}),
    ...(paymentReference ? { payment_reference: paymentReference } : {}),
    // As the dry run resolved them: '' for none, so the approval does not
    // put back a channel context the caller cleared.
    notes: typeof preview.notes === 'string' ? preview.notes : '',
    default_dimensions: preview.default_dimensions ?? {},
    subtotal: preview.subtotal,
    vat_amount: preview.vat_amount,
    total: preview.total,
    items: items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      unit_price: item.unit_price,
      line_total: item.line_total,
      account_number: item.account_number,
      vat_rate: item.vat_rate,
      vat_amount: item.vat_amount,
      ...(item.vat_code ? { vat_code: item.vat_code } : {}),
      ...(item.reverse_charge_rate != null ? { reverse_charge_rate: item.reverse_charge_rate } : {}),
      ...(item.reverse_charge_deduction_share != null ? { reverse_charge_deduction_share: item.reverse_charge_deduction_share } : {}),
      apply_slp: item.apply_slp === true,
      dimensions: item.dimensions ?? {},
      ...(item.accrual_period_start || item.accrual_period_end || item.accrual_balance_account
        ? {
            accrual_period_start: item.accrual_period_start ?? null,
            accrual_period_end: item.accrual_period_end ?? null,
            accrual_balance_account: item.accrual_balance_account ?? null,
          }
        : {}),
    })),
  }
}

export async function convertInboxItemToSupplierInvoice(
  ctx: OperationContext,
  inboxItemId: string,
  body: ConvertInboxItemInput,
  options: {
    dryRun?: boolean
    emit?: (event: CoreEvent) => Promise<void>
    /**
     * The total the approver of a staged conversion was shown. The header is
     * the lines' on every door; this only stops an approval whose lines do
     * not add up to what was approved.
     */
    approvedTotal?: number
    /**
     * With dryRun: the dry run also answers the registration verifikat the
     * commit would post (preview.verifikat, null when it posts none now), or
     * the commit's refusal of it, such as no open fiscal year.
     */
    withVerifikat?: boolean
    /**
     * Register only an item still waiting for its first decision: set for
     * the approval of the inbox's own proposal
     * (lib/operations/inbox-supplier-invoice-proposal.ts). An item a person
     * booked, linked to a bank row or moved to Arkiv meanwhile is refused
     * with INBOX_PROPOSAL_ITEM_HANDLED: registering it as well would put
     * the purchase in the reskontra a second time.
     */
    requireOpenItem?: boolean
    /**
     * A line that carries none of the periodisering fields (all three
     * undefined) gets the one the reading's stated period gives it, and the
     * result says so (stated_period). Set by the v1 door, where an agent
     * registers on its own; null on a line says none. Never by the editor's
     * door, where a person removed what the editor suggested, nor by an
     * approval, whose lines are what was approved.
     */
    statedPeriodDefault?: boolean
    /**
     * A supplier's credit note is registered on its own, as a supplier
     * invoice below zero, because it credits no whole registered invoice
     * (issue #2980 is the credit that does). Said by the person in the
     * editor, or staged as such by an agent and approved (stagedConversion);
     * any other credit note is handed to Kreditera or to a person.
     */
    ownCredit?: boolean
    /**
     * When the proposal being approved was staged (ownCredit): a credit of
     * the same amount registered since is one its card did not name.
     */
    stagedAt?: string
  } = {},
): Promise<OperationOutcome<ConvertInboxItemResult>> {
  const { supabase, companyId, userId, log } = ctx
  const emit = options.emit ?? ((event: CoreEvent) => eventBus.emit(event))

  // A självfaktura is our own document (crm#1367): it is registered through
  // POST /supplier-invoices, never converted from a supplier's underlag.
  if (body.is_self_billed) {
    return { ok: false, code: 'SI_SELF_BILL_UNSUPPORTED', details: { reason: 'inbox_item_id' } }
  }

  const { data: stored, error: fetchError } = await supabase
    .from('invoice_inbox_items')
    .select(`*, ${INBOX_ITEM_DOCUMENT_HOLD}`)
    .eq('id', inboxItemId)
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not a missing item; an id that is no uuid (22P02) is.
  // Nothing is written yet: at approval the proposal stays pending.
  if (fetchError && fetchError.code !== '22P02') return { ...failed(fetchError), returnToPending: true }
  if (!stored) return { ok: false, code: 'INBOX_ITEM_NOT_FOUND' }
  // A credited (or reversed) invoice no longer holds the item, nor does the
  // verifikat its document sits on once that books nothing: the underlag can
  // be registered again (released-underlag.ts). Fails closed on a read error.
  const released = await releasedForRegistration(supabase, companyId, stored as unknown as InvoiceInboxItem & DocumentHoldRow)
    .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (released instanceof Error) return failed(released)
  const { item, release } = released
  if (item.created_supplier_invoice_id) {
    return { ok: false, code: 'INBOX_ITEM_ALREADY_CONVERTED', details: { supplier_invoice_id: item.created_supplier_invoice_id } }
  }
  if (options.requireOpenItem && !isOpenInboxItem(item)) {
    return {
      ok: false,
      code: 'INBOX_PROPOSAL_ITEM_HANDLED',
      details: {
        inbox_item_id: inboxItemId,
        journal_entry_id: item.created_journal_entry_id ?? item.document_journal_entry_id ?? null,
        matched_transaction_id: item.matched_transaction_id ?? null,
        routed_to_arkiv: !!(item as { routed_to_arkiv_at?: string | null }).routed_to_arkiv_at,
      },
    }
  }
  const creditTarget = () => resolveInboxCreditTarget(supabase, companyId, item, { supplierId: body.supplier_id })
  const creditNoteRefusal = async (): Promise<Failure> => ({
    ok: false,
    code: 'INBOX_ITEM_IS_CREDIT_NOTE',
    details: { credit_target: await creditTarget() },
  })
  if (!options.ownCredit && resolveInboxKind(item) === 'credit_note') return creditNoteRefusal()
  // Asked again here: since the editor opened or the proposal was staged, the
  // invoice it is for may have been registered or credited, or the credit note
  // registered by another door.
  if (options.ownCredit) {
    try {
      const target = await creditTarget()
      if (!mayStandOnItsOwn(target)) {
        const code = target.status === 'already_credited' ? 'SI_CREDIT_ALREADY_CREDITED' : 'INBOX_ITEM_IS_CREDIT_NOTE'
        return { ok: false, code, details: { credit_target: target } }
      }
      // The unique index lets a kreditfaktura's number be used again, and
      // refuses a live invoice's only once an ankomstnummer is drawn.
      const number = body.supplier_invoice_number ?? null
      const registered = await findRegisteredCredits(supabase, companyId, {
        supplierId: body.supplier_id,
        number,
        total: options.approvedTotal ?? null,
        currency: body.currency ?? 'SEK',
      })
      const [sameNumber] = registered.sameNumber
      const existing = await readDuplicateNumberHolder(supabase, companyId, body.supplier_id, sameNumber?.supplier_invoice_number ?? number)
      if (sameNumber || (existing && existing.status !== 'credited' && existing.status !== 'reversed')) {
        return { ok: false, code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER', details: { existing } }
      }
      // Plainly another credit note: both have a number of their own, or
      // neither has and this one names a registered invoice, which that one
      // did not credit (the number it was given would be the same).
      const printed = isSuppliersOwnCreditNumber(number)
      const isAnother = (credit: RegisteredCredit) =>
        isSuppliersOwnCreditNumber(credit.supplier_invoice_number) === printed && (printed || target.matched_on === 'invoice_number')
      const stagedAt = options.stagedAt ? Date.parse(options.stagedAt) : null
      const since = stagedAt === null
        ? undefined
        : registered.sameAmount.find((credit) => Date.parse(credit.created_at) > stagedAt && !isAnother(credit))
      if (since) {
        const named = `${since.supplier_invoice_number ?? 'utan nummer'}, ${since.invoice_date}`
        return {
          ok: false,
          code: 'SI_CREDIT_ALREADY_CREDITED',
          details: { existing: { id: since.id, supplier_invoice_number: since.supplier_invoice_number, invoice_date: since.invoice_date } },
          messageSv: `En kreditfaktura på samma belopp från leverantören har registrerats efter förslaget: ${named}. Är det samma kreditfaktura är den redan registrerad. Är det en annan, lägg förslaget på nytt.`,
          messageEn: `A credit note of the same amount from the supplier was registered after this proposal: ${since.supplier_invoice_number ?? 'without a number'}, ${since.invoice_date}. If it is the same credit note, it is registered already. If it is another one, stage the proposal again.`,
        }
      }
    } catch (readError) {
      return { ...failed(readError), returnToPending: true }
    }
  }
  // The other half of this purchase is booked already: registering it would book the purchase twice.
  // A read that fails is not "nothing booked". Nothing is written yet: at approval the proposal stays pending.
  let pairBooked: Awaited<ReturnType<typeof refuseWhenPairBooked>>
  try {
    pairBooked = await refuseWhenPairBooked(supabase, companyId, inboxItemId)
  } catch (guardError) {
    return { ...failed(guardError), returnToPending: true }
  }
  if (pairBooked) return { ok: false, code: pairBooked.code, details: pairBooked.details, messageSv: pairBooked.messageSv }

  const { data: supplier, error: supplierError } = await supabase
    .from('suppliers')
    .select('*')
    .eq('id', body.supplier_id)
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not "no such supplier": told that, an agent creates the supplier a second time.
  // Nothing is written yet: at approval the proposal stays pending.
  if (supplierError && supplierError.code !== '22P02') return { ...failed(supplierError), returnToPending: true }
  if (!supplier) return { ok: false, code: 'SUPPLIER_NOT_FOUND' }
  // No förfallodatum given: the invoice date plus the supplier's terms.
  const dueDate = resolveSupplierInvoiceDueDate(body.due_date, body.invoice_date, supplier.default_payment_terms)

  // The stored treatment decides what a line that omits vat_rate falls back
  // to (#2553). A foreign supplier defaults to reverse charge and the
  // treatment follows the flag: the same resolution as POST /supplier-invoices.
  const { reverseCharge, vatTreatment } = resolveSupplierInvoiceReverseCharge(
    supplier.supplier_type as string | null,
    body,
  )
  const reverseChargeKind = resolveSupplierInvoiceReverseChargeKind(
    // Beside a VAT registration abroad the kind is refused as the
    // contradiction it is (resolveRegistrationPurchase below).
    supplier.supplier_type as string | null, reverseCharge, body.vat_registration_id ? null : body.reverse_charge_kind,
  )
  if (!reverseChargeKind.ok) return reverseChargeKind

  const payableAccount = payableRowAccountRefusal(body.items)
  if (payableAccount) return payableAccount

  // Särskild löneskatt (SLP): the 7533/2514 pair is only lawful on 741x
  // pension premiums and cannot be combined with periodisering on the row.
  if (body.items.some((line) => line.apply_slp && !isSlpPensionAccount(line.account_number))) {
    return { ok: false, code: 'SI_CREATE_SLP_INVALID_ACCOUNT' }
  }
  if (
    body.items.some(
      (line) =>
        line.apply_slp && (line.accrual_period_start || line.accrual_period_end || line.accrual_balance_account),
    )
  ) {
    return { ok: false, code: 'SI_CREATE_SLP_ACCRUAL' }
  }

  // Periodisering requires faktureringsmetoden, and never rides a reverse
  // charge invoice: the expense line carries the VAT base for rutor 20-32,
  // so moving the net to a 17xx/29xx account would corrupt the momsdeklaration.
  let hasAccrualItems = body.items.some((line) => line.accrual_period_start && line.accrual_period_end)
  if (hasAccrualItems && reverseCharge) {
    return { ok: false, code: 'SI_CREATE_ACCRUAL_REVERSE_CHARGE' }
  }
  // The accounting method (periodisering, booking on issue) and the VAT
  // registration the lines depend on, read once. Fail closed (accounted#58):
  // an unreadable row used to mean "accrual, VAT-registered".
  const settingsRead = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking, vat_registered, entity_type')
    .eq('company_id', companyId)
    .single()
  const method = checkAccountingMethod(settingsRead)
  if (!method.ok) return { ok: false, code: method.code, details: method.details }
  const settings = settingsRead.data
  // The company may have gone over to kontantmetoden since it was staged.
  // Under kontantmetoden a person registers it in the inbox, to wait for the
  // refund; an approval (approvedTotal) keeps to what the agent's card said.
  if (options.ownCredit) {
    const moment = ownCreditMoment(body.currency ?? 'SEK', settings)
    if (moment === 'none' || (moment === 'waits_for_refund' && options.approvedTotal !== undefined)) {
      return { ok: false, code: 'SI_OWN_CREDIT_UNSUPPORTED' }
    }
  }
  if (hasAccrualItems && method.accountingMethod !== 'accrual') {
    return {
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      details: { reason: 'accrual_requires_accrual_method' },
    }
  }

  // Same currency policy as POST /api/supplier-invoices and the v1 create:
  // inbox items are AI-extracted, the currency comes off the PDF and the rate
  // never does, so a missing rate is fetched and an unresolvable one refused.
  // Resolved before the arrival number so a refusal burns no ankomstnummer.
  const fx = await resolveSupplierInvoiceExchangeRate(supabase, {
    currency: body.currency,
    invoiceDate: body.invoice_date,
    suppliedRate: body.exchange_rate,
  })
  if (!fx.ok) {
    return {
      ok: false,
      code: 'SI_FX_RATE_MISSING',
      details: { currency: fx.currency, invoice_date: fx.invoiceDate, ...(fx.temporary ? { temporary: true } : {}) },
    }
  }

  // Kostnadsställe/projekt (dimensions PR7): the invoice-level bag lands on
  // every generated line, a line's own bag merges over it on the expense
  // line that item books to. The bag sent ({} included), else the
  // supplier's default (accounted#144). Normalized through the same gate the
  // MCP door uses; the registry itself is checked when the verifikat is booked.
  const defaultDimensions = invoiceDefaultDimensions(body.default_dimensions, supplier)

  // Typed as the create path's computed row: a supplier_invoice_items field
  // that path writes (dimensions among them) cannot be left out here again.
  const pricedItems: ComputedSupplierInvoiceItem[] = body.items.map((line, index) => {
    const vatRate = line.vat_rate ?? defaultVatRateForTreatment(vatTreatment)
    const lineTotal = convertLineTotal(line)
    // A line's own VAT (items[].vat_amount) is kept as given; the others get
    // their share of the document's VAT per rate below.
    const vatAmount = line.vat_amount != null ? roundOre(line.vat_amount) : netVat(lineTotal, vatRate)
    const accrues = Boolean(line.accrual_period_start && line.accrual_period_end)
    return {
      sort_order: index,
      description: line.description,
      quantity: line.amount != null ? 1 : (line.quantity ?? 1),
      unit: line.amount != null ? 'st' : (line.unit || 'st'),
      unit_price: line.amount != null ? lineTotal : (line.unit_price ?? 0),
      line_total: lineTotal,
      account_number: line.account_number,
      vat_code: line.vat_code || null,
      vat_rate: vatRate,
      vat_amount: vatAmount,
      // Self-assessed RC rate or null: the engine defaults to 25 % huvudregeln.
      reverse_charge_rate: reverseCharge ? (line.reverse_charge_rate ?? null) : null,
      // As sent until reverseChargeDeductionRefusal has read it; then the
      // share below 1 or null (all of it deducted).
      reverse_charge_deduction_share: line.reverse_charge_deduction_share ?? null,
      // Periodisering frozen onto the line; an omitted balance account takes
      // the form's suggestion (suggestExpenseBalanceAccount, accounted#113).
      accrual_period_start: accrues ? (line.accrual_period_start ?? null) : null,
      accrual_period_end: accrues ? (line.accrual_period_end ?? null) : null,
      accrual_balance_account: accrues
        ? (line.accrual_balance_account ??
          suggestExpenseBalanceAccount(line.account_number, line.accrual_period_end, body.invoice_date))
        : null,
      dimensions: coerceDimensionsBag(line.dimensions) ?? {},
      apply_slp: line.apply_slp === true,
    }
  })
  // Under a VAT registration in another country the rates and accounts are
  // the registration's, and none of the Swedish VAT rules apply.
  const registration = await resolveRegistrationPurchase(
    supabase,
    companyId,
    body,
    body.items.map((line, index) => ({ ...line, line_total: pricedItems[index].line_total })),
    method.accountingMethod,
  )
  if (registration && !registration.ok) return registration
  if (registration) {
    registration.rows.forEach((row, index) => Object.assign(pricedItems[index], row))
  } else {
    // Reverse charge: the seller charged no Swedish moms, so no line may carry a rate.
    const reverseChargeRefusal = reverseChargeLineRateRefusal(reverseCharge, pricedItems)
    if (reverseChargeRefusal) return reverseChargeRefusal
    // Nor may a line sit on an account that declares the purchase in a box of
    // its own: the basis pair would declare it twice.
    const reverseChargeChart = reverseCharge ? await fetchChartVatTreatments(supabase, companyId) : null
    const accountRefusal = reverseChargeAccountRefusal(reverseCharge, pricedItems, reverseChargeChart)
    if (accountRefusal) return accountRefusal
    // A share of the self-assessed moms only where the registration books it.
    const deductionRefusal = reverseChargeDeductionRefusal(reverseCharge, pricedItems, reverseChargeChart, body.currency ?? 'SEK')
    if (deductionRefusal) return deductionRefusal
    for (const item of pricedItems) {
      item.reverse_charge_deduction_share = reverseCharge ? reverseChargeDeductionShareOf(item) : null
    }
  }

  // VAT per rate as the document has it, the same rule as createSupplierInvoice:
  // the VAT on the summed base or the stated vat_breakdown, spread onto the
  // lines so they sum to it (crm#1367). Before the seller-VAT fold, so a
  // company without avdragsrätt folds the document's VAT into the cost.
  const documentVat = allocateDocumentVat(
    pricedItems.map((line, index) => ({
      lineTotal: line.line_total,
      rate: line.vat_rate,
      overrideVat: body.items[index].vat_amount ?? null,
    })),
    body.vat_breakdown?.map((entry) => ({ rate: entry.vat_rate, vatAmount: entry.vat_amount })) ?? null,
  )
  if (!documentVat.ok) return { ok: false, code: documentVat.code, details: documentVat.details }
  documentVat.lineVat.forEach((lineVat, index) => {
    pricedItems[index].vat_amount = lineVat
    pricedItems[index].vat_rate = rateForStoredRowVat(pricedItems[index].line_total, pricedItems[index].vat_rate, lineVat)
  })

  // Icke momsregistrerad (feedback seq 708521): amounts arrive excluding VAT
  // with the seller's rate, and a company with no avdragsrätt owes the
  // seller the VAT as part of the cost. The editor folds it before it
  // submits; any other caller is folded here, so a line never books 2641 the
  // company can never reclaim (lib/bookkeeping/vat-registration.ts). Another
  // country's VAT is deducted by that country's registration instead.
  const sellerVatFold = !registration && sellerVatIsCost(settings?.vat_registered, reverseCharge)
    ? foldSellerVatIntoCost(pricedItems)
    : null
  const costItems = sellerVatFold ? sellerVatFold.lines : pricedItems

  // The periodisering the stated period gives the lines the caller said
  // nothing about (statedPeriodDefault): measured on the invoice, every
  // line's cost as it books together, the seller's VAT in it for a company
  // without avdragsrätt, at the rate the invoice registers at. The reading
  // the item's read shows: its own, else its document's (getInboxItem), so
  // the period GET inbox-items/{id} names (accrual_suggestion) is the one
  // applied.
  let statedPeriod: StatedPeriodOutcome | undefined
  let items = costItems
  if (options.statedPeriodDefault) {
    const reading = item.extracted_data ?? (item.document_id ? await documentReading(supabase, companyId, item.document_id) : null)
    const defaults = await statedPeriodDefaults(supabase, companyId, {
      reading: reading as Parameters<typeof statedPeriodDefaults>[2]['reading'],
      invoiceDate: body.invoice_date,
      currency: fx.rate.currency,
      exchangeRate: fx.rate.exchangeRate,
      invoiceAmount: invoiceAmountOfRows(costItems.map((line) => line.line_total)),
      reverseCharge,
      accountingMethod: method.accountingMethod,
      entityTypeHint: (settings as { entity_type?: unknown } | null)?.entity_type,
      lines: body.items.map((line, index) =>
        line.apply_slp ||
        // Part of its VAT is a cost now, so its cost is not spread.
        costItems[index].reverse_charge_deduction_share != null ||
        line.accrual_period_start !== undefined ||
        line.accrual_period_end !== undefined ||
        line.accrual_balance_account !== undefined
          ? null
          : { amount: costItems[index].line_total, account: costItems[index].account_number },
      ),
    })
    if (defaults.accruals.some(Boolean) || defaults.skipped.length > 0) {
      const accrued = costItems.map((line, index) => ({ ...line, ...(defaults.accruals[index] ?? {}) }))
      items = accrued
      hasAccrualItems = accrued.some((line) => line.accrual_period_start && line.accrual_period_end)
      statedPeriod = {
        accruals: defaults.accruals.flatMap((accrual, index) =>
          accrual
            ? [accrualSummary(index, accrued[index], accrual, { currency: fx.rate.currency, exchangeRate: fx.rate.exchangeRate })]
            : [],
        ),
        skipped: defaults.skipped.map((skip) => ({ line_number: skip.index + 1, reason: skip.reason })),
      }
    }
  }

  // An upplupen kostnad (29xx line) books its months right after the
  // registration: refuse a month that cannot take its entry before an
  // ankomstnummer is drawn (the registration builder checks again).
  if (hasAccrualItems && booksInvoicesOnIssue(settings)) {
    try {
      await assertAccruedCostLinesBookable(supabase, companyId, body.invoice_date, items)
    } catch (err) {
      if (isBookkeepingError(err)) return { ok: false, code: 'SI_CREATE_FAILED', error: err }
      throw err
    }
  }

  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0)
  const totalVat = items.reduce((sum, i) => sum + i.vat_amount, 0)
  // `total` and `total_sek` must round identically or a SEK invoice ends up
  // one öre apart. Reverse charge: the payable is the net.
  const total = supplierInvoicePayableTotal(subtotal, totalVat, reverseCharge)
  const {
    subtotal_sek: subtotalSek,
    vat_amount_sek: vatAmountSek,
    total_sek: totalSek,
  } = supplierInvoiceSekAmounts(fx.rate, { subtotal, vatAmount: totalVat, total })

  // WhatsApp-sourced items: when the request carries NO notes field at all,
  // default to the rendered chat context (representation deltagare + syfte).
  // Presence decides, not truthiness: `notes: ""` is an explicit clear.
  const notes =
    body.notes === undefined
      ? renderChannelContextNotes((item as { channel_context?: InboxChannelContext | null }).channel_context)
      : body.notes.trim() || null

  // Below zero it credits something, however the document was read: a credit
  // note is never a payable (issue #2980). Registered on its own it is below
  // zero, or it would be one.
  const belowZero = total < 0 || subtotal < 0 || (options.approvedTotal ?? 0) < 0
  if (options.ownCredit) {
    if (!isCreditNoteDocument({ total })) return { ok: false, code: 'SI_OWN_CREDIT_NOT_NEGATIVE', details: { total } }
  } else if (belowZero) {
    return creditNoteRefusal()
  }

  // Whether confirming posts the registration verifikat: the dry run says
  // what the commit below does.
  const booksOnRegistration = supplierInvoiceBooksOnRegistration(
    settings,
    { reverse_charge: reverseCharge, reverse_charge_kind: reverseChargeKind.kind },
    supplier.supplier_type as string | null,
  )

  // The item is booked already, by its stamp or by the verifikat its document
  // sits on: a verifikat of its own here books the purchase a second time. So
  // does the later Bokför of a credit, which looks at the invoice alone.
  if (booksOnRegistration || options.ownCredit) {
    const booking = await bookingStateOfItem(supabase, companyId, item)
    if (booking.state === 'error') return failed(booking.error)
    if (booking.state === 'booked') {
      return { ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED', details: { inbox_item_id: inboxItemId, journal_entry_id: booking.journal_entry_id } }
    }
  }

  // An approval: the registration credits 2440 with the lines plus their VAT,
  // so a total the approver saw that they do not reach stops here, before an
  // ankomstnummer is drawn. Where nothing is deductible, or the company has no
  // avdragsrätt, the lines are the payable by rule and nothing can disagree.
  const payableIsTheLines = reverseCharge || !!sellerVatFold || (!registration && !treatmentDeductsInputVat(vatTreatment))
  if (options.approvedTotal !== undefined && !payableIsTheLines) {
    const gap = supplierInvoiceTotalsGap(options.approvedTotal, items)
    if (exceedsSupplierInvoiceTotalsTolerance(gap, items.length)) {
      log.warn('refused a staged inbox supplier invoice whose lines do not add up to its total', { inboxItemId, gap })
      return {
        ok: false,
        code: 'SI_CREATE_TOTALS_MISMATCH',
        details: { gap },
        messageSv:
          `${getErrorEntry('SI_CREATE_TOTALS_MISMATCH')?.message_sv} `
          + `Raderna inklusive moms: ${supplierInvoiceLinesInclVat(items)}, totalbelopp: ${roundOre(options.approvedTotal)}.`,
      }
    }
  }

  // The invoice as the commit below inserts it, less what only the commit
  // draws (the ankomstnummer) or reads (the payee the document states): the
  // dry run builds its verifikat over this same row.
  const invoiceRow = {
    supplier_id: body.supplier_id,
    supplier_invoice_number: body.supplier_invoice_number,
    invoice_date: body.invoice_date,
    due_date: dueDate,
    delivery_date: body.delivery_date || null,
    status: 'registered' as const,
    currency: fx.rate.currency,
    exchange_rate: fx.rate.exchangeRate,
    // Which day's kurs the SEK amounts were translated at (BFL 5 kap).
    exchange_rate_date: fx.rate.exchangeRateDate,
    vat_treatment: vatTreatment,
    reverse_charge: reverseCharge,
    reverse_charge_kind: reverseChargeKind.kind,
    ...(registration?.header ?? {}),
    payment_reference: body.payment_reference || null,
    subtotal: roundOre(subtotal),
    subtotal_sek: subtotalSek,
    vat_amount: roundOre(totalVat),
    vat_amount_sek: vatAmountSek,
    total,
    total_sek: totalSek,
    remaining_amount: total,
    document_id: item.document_id || null,
    notes,
    // Invoice-level bag; the registration, periodisering and payment
    // generators apply it to every line they book.
    default_dimensions: defaultDimensions,
  }
  // A line on a balance sheet account a purchase rarely lands on (2893, 1930),
  // as createSupplierInvoice warns on it.
  const lineWarning = balanceAccountLineWarning(items)

  if (options.dryRun) {
    // The registration verifikat as the commit posts it: the same builder
    // over the same row and lines, its accounts judged as the engine judges
    // them. The ankomstnummer, drawn at the commit, only names its text.
    const planned = options.withVerifikat
      ? await previewRegistrationVerifikat(ctx, {
          header: { ...invoiceRow, id: '', arrival_number: null, is_self_billed: false } as unknown as SupplierInvoice,
          items,
          supplierType: supplier.supplier_type as string,
          supplierName: supplier.name as string,
          entityType: null,
          body,
          booksOnRegistration,
          paidPrivately: false,
          total,
          vatAmount: totalVat,
          exchangeRate: fx.rate.exchangeRate,
          documentId: invoiceRow.document_id,
          inboxItemId,
        })
      : null
    if (planned && !planned.ok) return planned
    return {
      ok: true,
      dryRun: true,
      preview: {
        inbox_item_id: inboxItemId,
        supplier_id: body.supplier_id,
        supplier_name: (supplier.name as string | null) ?? null,
        supplier_invoice_number: body.supplier_invoice_number,
        invoice_date: body.invoice_date,
        due_date: dueDate,
        currency: fx.rate.currency,
        exchange_rate: fx.rate.exchangeRate,
        exchange_rate_date: fx.rate.exchangeRateDate,
        vat_treatment: vatTreatment,
        reverse_charge: reverseCharge,
        reverse_charge_kind: reverseChargeKind.kind,
        ...(registration ? { ...registration.header, vat_registration_number: registration.vatNumber } : {}),
        subtotal: roundOre(subtotal),
        vat_amount: roundOre(totalVat),
        total,
        total_sek: totalSek,
        document_id: item.document_id || null,
        notes,
        default_dimensions: defaultDimensions,
        items,
        vat_by_rate: documentVat.byRate,
        ...(sellerVatFold
          ? {
              vat_registration: {
                vat_registered: false,
                seller_vat_added_to_cost: sellerVatFold.sellerVat,
                note: sellerVatAsCostNote(sellerVatFold.sellerVat, total),
              },
            }
          : {}),
        would_create_registration_journal_entry: booksOnRegistration,
        ...(statedPeriod ? { stated_period: statedPeriod } : {}),
        ...(planned ? { verifikat: planned.verifikat } : {}),
        // Registered again after a credit: the invoice that held the item,
        // and whether the new registration gets its own copy of the document.
        ...(release.supplier_invoice_id || release.copy_from_document_id
          ? {
              registers_again: {
                released_supplier_invoice_id: release.supplier_invoice_id,
                copies_document: release.copy_from_document_id !== null,
              },
            }
          : {}),
        ...(lineWarning ? { warnings: [lineWarning] } : {}),
      },
    }
  }

  // The model's original reading of the underlag, taken before anything is written.
  const extractionSnapshot = await snapshotInboxExtraction(supabase, companyId, item)

  // The scan (or Peppol's PaymentMeans) read the supplier's giro or IBAN with
  // everything else. The invoice keeps what it states (payee_*), compared
  // with the supplier card before the card is touched (the backfill below).
  const scannedSupplier = inboxStatedPaymentDetails(item.extracted_data)
  const payeeAssessment = await assessRegisteredPayee(supabase, companyId, supplier.id as string, scannedSupplier)
  if (payeeAssessment.alert) {
    log.info('inbox invoice states bank details the supplier card lacks', { supplierId: supplier.id, alert: payeeAssessment.alert })
  }

  const inserted = await insertWithArrivalNumber(supabase, companyId, (arrivalNumber) => supabase
    .from('supplier_invoices')
    .insert({
      user_id: userId,
      company_id: companyId,
      arrival_number: arrivalNumber,
      ...invoiceRow,
      // What the document itself says to pay to, validated: a payment
      // compares it with the supplier card instead of trusting either.
      payee_bankgiro: payeeAssessment.stated.payee_bankgiro,
      payee_plusgiro: payeeAssessment.stated.payee_plusgiro,
      payee_iban: payeeAssessment.stated.payee_iban,
      payee_bic: payeeAssessment.stated.payee_bic,
    })
    .select()
    .single())
  if (!inserted.drawn) {
    log.error('inbox convert: arrival number allocation failed', (inserted.error as Error | null) ?? new Error('null arrival_number'))
    return { ok: false, code: 'SI_CREATE_FAILED', details: { step: 'arrival_number' } }
  }
  const { data: invoice, error: invoiceError } = inserted

  if (invoiceError || !invoice) {
    // A unique-index hit on (company_id, supplier_id, supplier_invoice_number)
    // is a recoverable conflict: the invoice is already registered (often by
    // hand, then converted from the same inbox document). Answer the existing
    // row, read under the company filter, and only server-authoritative
    // fields (never the request body echoed back).
    const pgErr = invoiceError as { code?: string; message?: string } | null
    const isDuplicateNumber =
      pgErr?.code === '23505' && (pgErr.message || '').includes('idx_supplier_invoices_company_supplier_number')
    if (isDuplicateNumber) {
      return {
        ok: false,
        code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER',
        details: {
          existing: await readDuplicateNumberHolder(supabase, companyId, body.supplier_id, body.supplier_invoice_number),
        },
      }
    }
    return failed(invoiceError ?? new Error('Failed to create invoice'))
  }

  // Taken out again when the invoice cannot stand: its items go with it
  // (ON DELETE CASCADE), and the item is never marked converted against it.
  // An item this conversion claimed (below) gets back what it named before
  // (nothing, or the credited invoice it is registered again from), only
  // while it still names this invoice, or nothing once that is deleted
  // (ON DELETE SET NULL).
  let itemClaimed = false
  const giveItemBack = async () => {
    if (!itemClaimed) return
    const { error: giveBackError } = await supabase
      .from('invoice_inbox_items')
      .update({ created_supplier_invoice_id: release.supplier_invoice_id })
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .or(`created_supplier_invoice_id.eq.${invoice.id},created_supplier_invoice_id.is.null`)
    if (giveBackError) {
      log.warn('inbox convert: item not given back after a failed registration', { inboxItemId, supplierInvoiceId: invoice.id, error: giveBackError.message })
    }
  }
  // False when the invoice is still there. Its item is given back only once
  // it is gone: let go of before, the same underlag could be registered a
  // second time while this invoice stands.
  const removeInvoice = async (): Promise<boolean> => {
    if (!(await hardDeleteSupplierInvoice(supabase, companyId, invoice.id as string, log, 'inbox_convert'))) return false
    await giveItemBack()
    return true
  }
  // The invoice as the answer names it, should it have to stay.
  const leftBehind: KeptInvoice = { id: invoice.id as string, number: invoice.supplier_invoice_number as string | null }
  // Nothing is booked: the invoice goes and the failure is the answer, or it
  // could not be deleted and is named.
  const takenOut = async (failure: Failure, kept = leftBehind): Promise<Failure> =>
    (await removeInvoice()) ? failure : (await keptInvoiceFailure(ctx, 'standing', kept, release.copy_from_document_id)) ?? failure

  // A share is named only when one is stored (create.ts says why).
  const itemInserts = items.map(({ reverse_charge_deduction_share: share, ...line }) => ({
    supplier_invoice_id: invoice.id,
    ...line,
    ...(share != null ? { reverse_charge_deduction_share: share } : {}),
  }))
  const { data: insertedItems, error: itemsError } = await supabase
    .from('supplier_invoice_items')
    .insert(itemInserts)
    .select('id, sort_order')
  if (itemsError) return takenOut(failed(itemsError), { ...leftBehind, withoutRows: true })

  // The item names its invoice before a verifikat is posted or a document
  // copied for it, and only while its pointer still holds what was read: no
  // supplier invoice (whereInboxItemOpen's condition on the column), or the
  // credited invoice the new one takes the pointer over from. Of two doors
  // taking the item at once (its document attached to a registered invoice,
  // attach-underlag.ts, or a second conversion), one wins; this one, losing,
  // takes its invoice out again and is refused as already converted. The
  // other columns that reading checks were never this door's to refuse on: a
  // conversion that posts nothing registers an item a verifikat books.
  const claimItem = () => supabase
    .from('invoice_inbox_items')
    .update({ created_supplier_invoice_id: invoice.id })
    .eq('id', inboxItemId)
    .eq('company_id', companyId)
  const { data: claimed, error: claimError } = await (
    release.supplier_invoice_id
      ? claimItem().eq('created_supplier_invoice_id', release.supplier_invoice_id)
      : claimItem().is('created_supplier_invoice_id', null)
  ).select('id')
  if (claimError) {
    // It may have landed: the give-back is keyed on this invoice.
    itemClaimed = true
    if (await removeInvoice()) return failed(claimError)
    // The invoice stays, so the item is asked for once more: left open beside
    // it, the same underlag could be registered a second time. Only from what
    // was read, or from this invoice (its first claim landed and the answer
    // was lost): another invoice that took the item since then keeps it.
    const read = release.supplier_invoice_id ? `eq.${release.supplier_invoice_id}` : 'is.null'
    const { data: reclaimed, error: reclaimError } = await claimItem()
      .or(`created_supplier_invoice_id.${read},created_supplier_invoice_id.eq.${invoice.id}`)
      .select('id')
    if (!reclaimError && (reclaimed as unknown[] | null)?.length) {
      return (await keptInvoiceFailure(ctx, 'standing', leftBehind, release.copy_from_document_id)) ?? failed(claimError)
    }
    log.error('inbox convert: the invoice left behind did not get its item', reclaimError ?? claimError, { inboxItemId, supplierInvoiceId: invoice.id })
    return keptInvoiceAnswer({ ...leftBehind, withoutItem: true })
  }
  if (!claimed || (claimed as unknown[]).length === 0) {
    const removed = await removeInvoice()
    // read-error-ignored: only names the invoice that took the item in the refusal; the refusal stands either way
    const { data: holder } = await supabase
      .from('invoice_inbox_items')
      .select('created_supplier_invoice_id')
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .maybeSingle()
    const takenBy = (holder as { created_supplier_invoice_id?: string | null } | null)?.created_supplier_invoice_id ?? null
    log.warn('inbox convert: another door took the item first; its invoice is taken out again', { inboxItemId, supplierInvoiceId: invoice.id, takenBy })
    // "Already converted" is read as done (the approval of a staged conversion): only when nothing stays.
    if (!removed) return keptInvoiceAnswer({ ...leftBehind, withoutItem: true })
    return { ok: false, code: 'INBOX_ITEM_ALREADY_CONVERTED', details: { supplier_invoice_id: takenBy } }
  }
  itemClaimed = true

  let registrationJournalEntryId: string | null = null
  // A periodisering that could not be created after the registration, and a
  // month of one that could not be posted.
  let scheduleFailed = false
  let releaseFailed = false
  // The released underlag got no copy: the invoice keeps the original, and
  // the person is told (the verifikat is posted and stands).
  let copyFailed = false

  // #967: deferred companies register WITHOUT booking; ekonomi books later.
  // Kontantmetoden books at payment, except an EU goods acquisition (ML
  // 7 kap. 26 §, supplierInvoiceBookingMoment).
  if (booksOnRegistration) {
    try {
      const journalEntry = await createSupplierInvoiceRegistrationEntry(
        supabase,
        companyId,
        userId,
        invoice as SupplierInvoice,
        items as SupplierInvoiceItem[],
        supplier.supplier_type,
        supplier.name,
        // The posting port's event, while POSTING_EVENTS is on: registered
        // from this inbox item by the person (or the approved operation).
        () => ({ linkBasis: linkBasisColumns('user_created'), inboxItemId }),
      )
      if (journalEntry) {
        registrationJournalEntryId = journalEntry.id
        ;(invoice as SupplierInvoice).registration_journal_entry_id = journalEntry.id
        await supabase
          .from('supplier_invoices')
          .update({ registration_journal_entry_id: journalEntry.id })
          .eq('id', invoice.id)

        // The verifikat has its underlag (BFL 5 kap 6 §). It was booked from
        // this document. A failed link fails nothing: the verifikat is posted
        // and immutable, and the invoice stays usable. A document that stays
        // on the verifikat of a credited registration goes on as a copy.
        if (item.document_id) {
          try {
            if (release.copy_from_document_id) {
              await copyReleasedUnderlag(supabase, companyId, userId, {
                sourceDocumentId: release.copy_from_document_id,
                supplierInvoiceId: invoice.id as string,
                journalEntryId: journalEntry.id,
              })
            } else {
              await linkToJournalEntry(supabase, companyId, item.document_id, journalEntry.id, linkBasisColumns('user_created'))
            }
          } catch (linkError) {
            // Told to the person only for the copy: a plain link that fails
            // has always been logged and anchored later by the nightly sweep.
            if (release.copy_from_document_id) copyFailed = true
            log.warn('inbox convert: document not linked to the registration verifikat', {
              documentId: item.document_id,
              journalEntryId: journalEntry.id,
              error: linkError instanceof Error ? linkError.message : String(linkError),
            })
          }
        }

        if (hasAccrualItems) {
          // Schedules + catch-up dissolutions for deferred lines. Never
          // fatal: the registration entry is committed; failures surface on
          // the periodiseringar page.
          const idBySortOrder = new Map(
            ((insertedItems ?? []) as Array<{ id: string; sort_order: number }>).map((row) => [row.sort_order, row.id]),
          )
          const itemsWithIds = items.map((line) => ({ ...line, id: idBySortOrder.get(line.sort_order) ?? null }))
          try {
            const scheduleResult = await createSchedulesForSupplierInvoice(
              supabase,
              companyId,
              userId,
              invoice as SupplierInvoice,
              itemsWithIds as unknown as SupplierInvoiceItem[],
              journalEntry.id,
            )
            if (scheduleResult.failed > 0) {
              scheduleFailed = true
              log.error('accrual schedule creation failed on inbox convert', {
                supplierInvoiceId: invoice.id,
                failed: scheduleResult.failed,
              })
            }
            if ((scheduleResult.releasesFailed ?? 0) > 0) releaseFailed = true
          } catch (err) {
            // The registration verifikat is posted: a throw here must never
            // reach the outer catch, which undoes the registration.
            log.error('accrual schedule creation threw on inbox convert', err as Error, {
              supplierInvoiceId: invoice.id,
            })
            releaseFailed = true
          }
        }
      } else {
        // null means no fiscal period covers invoice_date (every other
        // failure throws). Roll back so the item is never marked converted
        // against an unbooked invoice (an orphan understating 2440/2641).
        return await takenOut({
          ok: false,
          code: 'SI_CREATE_NO_FISCAL_PERIOD',
          details: { invoiceDate: (invoice as SupplierInvoice).invoice_date },
        })
      }
    } catch (err) {
      // The engine threw. A refusal (period lock, unbalanced entry, ...) posted
      // nothing and the invoice is taken out for the same reason; a failure
      // after the posting left a verifikat, so the books are asked, as the
      // create door asks them (undoFailedRegistration).
      const undone = await undoFailedRegistration(
        ctx,
        invoice.id as string,
        supplierInvoiceRegistrationDate(invoice as SupplierInvoice, supplier.supplier_type),
        'inbox_registration_journal_entry',
        { remove: removeInvoice },
      )
      if (undone === 'reversed') await giveItemBack()
      const kept = await keptInvoiceFailure(ctx, undone, leftBehind, release.copy_from_document_id)
      if (kept) {
        // The item keeps naming the invoice: converted again it would be registered twice.
        log.error('inbox convert: registration failed and could not be undone; the invoice is kept', err as Error, { inboxItemId, supplierInvoiceId: invoice.id })
        return kept
      }
      if (isBookkeepingError(err)) return { ok: false, code: 'SI_CREATE_FAILED', error: err }
      return {
        ok: false,
        code: 'SI_CREATE_FAILED',
        details: { reason: err instanceof Error ? err.message : 'unknown', step: 'registration_journal_entry' },
      }
    }
  } else if (release.copy_from_document_id) {
    // Registered again with no verifikat now: the invoice gets its own copy
    // of the underlag, which its booking anchors later.
    try {
      await copyReleasedUnderlag(supabase, companyId, userId, {
        sourceDocumentId: release.copy_from_document_id,
        supplierInvoiceId: invoice.id as string,
        journalEntryId: null,
      })
    } catch (copyError) {
      copyFailed = true
      log.warn('inbox convert: no copy of the released underlag for the invoice', {
        documentId: release.copy_from_document_id,
        supplierInvoiceId: invoice.id,
        error: copyError instanceof Error ? copyError.message : String(copyError),
      })
    }
  }

  // An agent's staged registration of the same item is now moot (crm#1074).
  await rejectSupersededInboxConversions(supabase, companyId, inboxItemId, invoice.id as string)

  // What the document states goes onto the card now the invoice exists, and
  // only what the card lacks, so the invoice can go into a betalfil without a
  // detour to the supplier card; an account the card does not have waits for
  // a person (lib/payments/payee-alerts.ts). Never throws.
  if (scannedSupplier && payeeAssessment.backfill) {
    await backfillSupplierPaymentDetails(supabase, companyId, supplier.id as string, scannedSupplier)
  }

  await recordInboxDecision(extractionSnapshot, {
    supplier_invoice_id: invoice.id as string,
    journal_entry_id: registrationJournalEntryId,
    fields: {
      supplier_name: supplier.name ?? null,
      supplier_org_number: supplier.org_number ?? null,
      invoice_number: body.supplier_invoice_number,
      invoice_date: body.invoice_date,
      due_date: dueDate,
      payment_reference: body.payment_reference ?? null,
      currency: fx.rate.currency,
      total,
      vat_amount: roundOre(totalVat),
      accounts: resultAccounts(items.map((line) => line.account_number)),
    },
    lines: await loadEntryLines(supabase, companyId, registrationJournalEntryId),
  }, userId, [
    // The item was not converted yet, and the payee was compared with the supplier card.
    passed('already_booked'),
    // Neither an alert nor a card that may be filled in: the two could not be compared, so no check is recorded.
    ...(payeeAssessment.alert
      ? [warned('payee_alert', payeeAlertWarning(payeeAssessment.alert).code)]
      : payeeAssessment.backfill
        ? [passed('payee_alert')]
        : []),
  ])

  // Registered now: an open copy of the item, read before it was, leaves the Inkorg too (./inbox-copy.ts). Never throws.
  await removeCopiesOfBooked(supabase, companyId, inboxItemId)

  // After every write: the detectors behind these count this registration too.
  try {
    await emit({
      type: 'supplier_invoice.registered',
      payload: { supplierInvoice: invoice as SupplierInvoice, companyId, userId },
    })
  } catch {
    /* non-blocking */
  }
  try {
    await emit({
      type: 'supplier_invoice.confirmed',
      payload: {
        inboxItem: { ...item, created_supplier_invoice_id: invoice.id } as InvoiceInboxItem,
        supplierInvoice: invoice as SupplierInvoice,
        userId,
        companyId,
      },
    })
  } catch {
    /* non-blocking */
  }

  return {
    ok: true,
    created: true,
    data: {
      invoice: invoice as SupplierInvoice,
      items: itemInserts,
      registration_journal_entry_id: registrationJournalEntryId,
      inbox_item_id: inboxItemId,
      ...(statedPeriod ? { stated_period: statedPeriod } : {}),
    },
    ...(payeeAssessment.alert || lineWarning || scheduleFailed || releaseFailed || copyFailed
      ? {
          warnings: [
            ...(payeeAssessment.alert ? [payeeAlertWarning(payeeAssessment.alert)] : []),
            ...(lineWarning ? [lineWarning] : []),
            ...(scheduleFailed ? [{ ...ACCRUAL_SCHEDULE_FAILED_WARNING }] : []),
            ...(releaseFailed ? [{ ...ACCRUAL_RELEASE_FAILED_WARNING }] : []),
            ...(copyFailed ? [{ ...RELEASED_UNDERLAG_COPY_FAILED_WARNING }] : []),
          ],
        }
      : {}),
  }
}
