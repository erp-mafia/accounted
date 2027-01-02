/**
 * Link an existing posted verifikat to a supplier invoice as its payment row.
 *
 * Used when the GL already contains the verifikat that paid the invoice: an
 * SIE-imported payment voucher, a manually entered bank-transfer voucher, a
 * bank row booked before the invoice was registered. No new journal entry is
 * created. Only a supplier_invoice_payments row is inserted pointing at the
 * existing journal_entry_id, plus the invoice's paid_amount / remaining_amount
 * / status are advanced.
 *
 * WHICH line of the voucher settles the invoice is not decided here: see
 * supplier-settlement-side.ts. It is the 244x debit (`ap_debit`), or, for a
 * kontantmetod company's invoice with no registration verifikat, the 19xx
 * credit (`bank_credit`): there Dr cost, Dr 2641 / Cr 1930 IS the payment of
 * the invoice, and refusing it left mark-paid, which books the cost and the
 * moms a second time, as the only way to close the invoice (issue #2854). A
 * purchase the owner paid with private money credits 2018 or 2893 instead and
 * settles the same way, on a verifikat that books a purchase (crm#1817).
 *
 * A voucher without the settlement side is rejected with
 * LINK_SI_VOUCHER_NO_AP_DEBIT / LINK_SI_VOUCHER_NO_BANK_CREDIT.
 *
 * ONE VERIFIKAT MAY PAY SEVERAL DEBTS (GitHub issue 3490). A bank payment that
 * covers several leverantörsskulder is one verifikat, and some of those debts
 * may have no invoice here at all (a company that came in by SIE carries them
 * as part of the 2440 opening balance). What a voucher can settle is therefore
 * its settlement side less the payment rows that already point at it for other
 * invoices, on both sides, and a link may state `amount`: this invoice's share
 * of it, in the invoice's currency. The share is bounded by the invoice's
 * remainder and by what the voucher has left; the rest stays available.
 * Without a stated share nothing is split on a guess: what the voucher has
 * left must fit inside the invoice's remainder
 * (LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING otherwise).
 */
import { dbError } from '@/lib/errors/db-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { emitSupplierInvoicePaidIfSettled } from '@/lib/invoices/paid-events'
import type { ScopeFreeLinkBasis } from '@/lib/links/link-basis'
import { createLogger } from '@/lib/logger'
import { findSignedBankPayment, signedBankPaymentDetails } from '@/lib/payments/orders/signed-payment'
import { autoReconcileTransactionForLinkedVoucher } from '@/lib/reconciliation/bank-reconciliation'
import { clearSettledInvoiceSuggestions } from './clear-settled-invoice-suggestions'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { documentCurrency, ledgerLineSideAmountIn } from '@/lib/bookkeeping/ledger-line-amount'
import type { SqlBusinessEventLink } from '@/lib/bookkeeping/business-event-link'
import { postingPort } from '@/lib/posting/port'
import type { SupplierInvoice, Supplier } from '@/types'
import {
  bookRegistrationBeforeSettlement,
  planRegistrationBeforeSettlementById,
  type RegistrationFirstRefusal,
} from '@/lib/supplier-invoices/registration-first'
import {
  SUPPLIER_SETTLEMENT_ACCOUNTS_BEYOND_PREFIX,
  resolveSupplierSettlementSide,
  settlementSign,
  settlesOnAccount,
  supplierInvoiceLinePostingAccounts,
  voucherBooksPurchase,
  vouchersBookingPurchase,
  vouchersRefundingPurchase,
  voucherRefundShare,
  refundedToSameAccounts,
  type PurchaseCheckLine,
  type SupplierSettlementSide,
  type SupplierSettlementSideName,
} from './supplier-settlement-side'
import {
  AMOUNT_TOLERANCE,
  DEFAULT_DATE_WINDOW_DAYS,
  EXCLUDED_SOURCE_TYPES,
  collectSettlementVouchers,
  lockedPeriodIds,
  rankVoucherCandidates,
  scoreNamedVoucherCandidate,
  scoreVoucherCandidate,
  sekBookedReason,
  sekBookedSettlement,
  storedRemaining,
  voucherCapacity,
  voucherLinkEvents,
  voucherShareFields,
  type SettlementSideLine,
  type VoucherRow,
  type VoucherScoreContext,
  type VoucherShareFields,
} from './voucher-matching-shared'
import type { VoucherNumber } from './voucher-label'
import { openCreditRegistrationIds } from './supplier-open-credit'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'
import { bankRefundInvoiceIds, cutoffCovers, latestPayableCutoffEnd } from './supplier-link-guards'

/**
 * The invoice's amounts as a link on `side` reads them: on ap_credit (an
 * invoice below zero) total, paid_amount and remaining_amount turned above
 * zero, so every guard and sum is the one the other sides run; elsewhere the
 * invoice itself. The twin of v_sign in link_supplier_invoice_to_voucher
 * (20261210002000).
 */
function amountsOnSide<T extends { total: number; paid_amount?: number | null; remaining_amount?: number | null }>(
  invoice: T,
  side: SupplierSettlementSide,
): T {
  if (settlementSign(side) === 1) return invoice
  return {
    ...invoice,
    total: -invoice.total,
    paid_amount: typeof invoice.paid_amount === 'number' ? -invoice.paid_amount : invoice.paid_amount,
    remaining_amount: typeof invoice.remaining_amount === 'number' ? -invoice.remaining_amount : invoice.remaining_amount,
  }
}

/** What a payment row uses of `side`, as the RPC's capacity counts it: a row
 *  of the other sign belongs to the other side of the voucher and uses none
 *  of this one (20261210002000). */
function rowUseOnSide(amount: number | string | null | undefined, side: SupplierSettlementSide): number {
  const value = Number(amount) || 0
  const sign = settlementSign(side)
  return Math.sign(value) === sign ? sign * value : 0
}

/** The rows that use the side: on ap_credit, never another invoice's 19xx refund. */
async function rowsUsingSide<R extends { supplier_invoice_id: string; amount: number | string | null }>(
  supabase: SupabaseClient,
  companyId: string,
  settlement: SupplierSettlementSide,
  rows: R[],
): Promise<R[]> {
  if (settlement.side !== 'ap_credit') return rows
  const negative = rows.filter((r) => Number(r.amount) < 0).map((r) => r.supplier_invoice_id)
  const refunds = await bankRefundInvoiceIds(supabase, companyId, negative)
  return refunds.size === 0 ? rows : rows.filter((r) => !refunds.has(r.supplier_invoice_id))
}

/** The rows that are 19xx refunds: a booked credit's row uses the 244x credit,
 *  not the verifikat's cost lines. */
async function refundRowsOnly<R extends { supplier_invoice_id: string; amount: number | string | null }>(
  supabase: SupabaseClient,
  companyId: string,
  rows: R[],
): Promise<R[]> {
  const negative = rows.filter((r) => Number(r.amount) < 0).map((r) => r.supplier_invoice_id)
  const refunds = await bankRefundInvoiceIds(supabase, companyId, negative)
  return rows.filter((r) => refunds.has(r.supplier_invoice_id))
}

/** The source type of a supplier invoice's registration verifikat. */
const SUPPLIER_REGISTRATION_SOURCE_TYPE = 'supplier_invoice_registered'

/**
 * The vouchers among `entries` that are a supplier invoice's registration:
 * their source type says so, or an invoice names them as its
 * registration_journal_entry_id. On ap_credit such a verifikat settles no
 * credit: it credits 244x for that invoice's own skuld (the RPC's same
 * refusal, 20261210002000). Null when the read failed.
 */
async function registrationVerifikatIds(
  supabase: SupabaseClient,
  companyId: string,
  entries: ReadonlyArray<{ id: string; source_type?: string | null }>,
): Promise<Set<string> | null> {
  const ids = new Set(entries.filter((e) => e.source_type === SUPPLIER_REGISTRATION_SOURCE_TYPE).map((e) => e.id))
  const rest = entries.filter((e) => !ids.has(e.id)).map((e) => e.id)
  for (const part of chunk(rest, 200)) {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('registration_journal_entry_id')
      .eq('company_id', companyId)
      .in('registration_journal_entry_id', part)
    if (error) return null
    for (const row of (data ?? []) as Array<{ registration_journal_entry_id: string | null }>) {
      if (row.registration_journal_entry_id) ids.add(row.registration_journal_entry_id)
    }
  }
  return ids
}

/** The refusal code for a verifikat with nothing on the invoice's side. */
function noSideCodeFor(side: SupplierSettlementSide): SupplierVoucherLinkErrorCode {
  if (side.side === 'bank_credit') return 'LINK_SI_VOUCHER_NO_BANK_CREDIT'
  if (side.side === 'bank_debit') return 'LINK_SI_VOUCHER_NO_BANK_DEBIT'
  if (side.side === 'ap_credit') return 'LINK_SI_VOUCHER_NO_AP_CREDIT'
  return 'LINK_SI_VOUCHER_NO_AP_DEBIT'
}

const log = createLogger('supplier-voucher-matching')

/** Ids per `.in()` when reading the payment rows of candidate vouchers. */
const PAYMENT_ROW_CHUNK = 100

/** Payment rows that already point at a voucher for ANOTHER invoice have used
 *  part of its settlement side, the 244x debit as much as the 19xx credit.
 *  Mirrors the capacity block of link_supplier_invoice_to_voucher
 *  (20261011153000; 19xx only before that). */
interface VoucherPaymentRow {
  journal_entry_id: string | null
  supplier_invoice_id: string
  amount: number | string | null
  currency: string | null
}

export interface SupplierVoucherCandidate extends VoucherShareFields {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string
  /** What this voucher can settle, always positive: the 244x debit
   *  (`ap_debit`) or the 19xx credit (`bank_credit`), less what payment rows
   *  for other invoices have already used of it. Expressed in `currency` below
   *  (the INVOICE's currency), never in the raw SEK ledger column: see
   *  ledgerLineSideAmountIn. Kept under this name for API/UI back-compat
   *  across both sides, as `ar_credit_amount` is on the customer side. */
  ap_debit_amount: number
  /** Which side of the voucher `ap_debit_amount` was read from. */
  settlement_side: SupplierSettlementSideName
  /** The unit `ap_debit_amount` is quoted in: always the invoice's currency. */
  currency: string
  /** Currency of the settlement line; nullable when the line stores SEK only. */
  ap_line_currency: string | null
  /** True when the voucher's fiscal period is closed (`is_closed`) or locked
   *  (`locked_at`), and also when that state could not be read: the flag never
   *  reports "open" on a failed lookup. */
  period_locked: boolean
  /** Confidence score 0..1 (or 0.99 for OCR match). */
  confidence: number
  /** Localized reason in Swedish. */
  match_reason: string
}

/**
 * Find posted journal entries that carry the invoice's settlement side (244x
 * debit, or 19xx credit: see the module header) and could plausibly be the
 * payment for this supplier invoice. Ranking mirrors the customer side: exact
 * amount + supplier match wins, then exact, then fuzzy (±1% capped at 500 SEK),
 * with a small bump for date proximity to due_date.
 *
 * `options.settlementSide` lets a caller that already resolved the side (to
 * show it) pass it in instead of paying for a second lookup.
 *
 * `options.includeShared` also offers vouchers that have MORE left than the
 * invoice needs and that nothing else ties to it: a payment of several debts,
 * linkable with a stated share (`link_amount`). Only the surfaces where a
 * person picks set it; the unattended reconcile pass keeps the amount matches.
 *
 * `options.voucher` reads only the voucher a person named by its number, at
 * any date (SettlementVoucherSearch.voucher).
 *
 * The last two are for a caller that asks whether a payment is booked already
 * and books it when it is not. `options.alsoPaidFrom` names accounts beside
 * 19xx that count on the bank_credit side, on a verifikat that books a
 * purchase, as the owner's private funds do. The link refuses them, so what
 * offers a voucher to link never sets it. `options.throwOnReadError` throws
 * where a failed read otherwise answers fewer candidates.
 */
export async function findMatchingVouchersForSupplierInvoice(
  supabase: SupabaseClient,
  companyId: string,
  invoice: SupplierInvoice & { supplier?: Supplier },
  options: {
    limit?: number
    dateWindowDays?: number
    settlementSide?: SupplierSettlementSide
    includeShared?: boolean
    voucher?: VoucherNumber
    alsoPaidFrom?: readonly string[]
    throwOnReadError?: boolean
  } = {},
): Promise<SupplierVoucherCandidate[]> {
  const { throwOnReadError = false } = options
  const limit = options.limit ?? 10
  const windowDays = options.dateWindowDays ?? DEFAULT_DATE_WINDOW_DAYS

  // Nothing left either way: no side can settle it, so the side is not read.
  const storedLeft =
    typeof invoice.remaining_amount === 'number'
      ? invoice.remaining_amount
      : roundOre(invoice.total - (invoice.paid_amount ?? 0))
  if (Math.abs(storedLeft) <= AMOUNT_TOLERANCE) return []

  const settlement =
    options.settlementSide ??
    (await resolveSupplierSettlementSide(supabase, companyId, invoice.id, { throwOnReadError }))
  // An invoice below zero is searched for on its magnitudes (ap_credit).
  const onSide = amountsOnSide(invoice, settlement)
  const remainingAmount = storedRemaining(onSide)
  if (remainingAmount <= AMOUNT_TOLERANCE) return []
  const invoiceCurrency = documentCurrency(invoice.currency)
  const logContext = { companyId, supplierInvoiceId: invoice.id }

  // The shared voucher-link matcher (voucher-matching-shared.ts), the same
  // search the customer side runs. A foreign invoice on the 244x side reads
  // every AP debit in the window, whatever its label: a payment voucher that
  // carries its 2440 debit in SEK only (an SIE import, a manual verifikat)
  // settles the invoice through the SEK-booked fallback, which the link
  // validator accepts too (feedback seq 930807).
  const byEntry = await collectSettlementVouchers({
    supabase,
    companyId,
    invoice: onSide,
    remainingAmount,
    side: {
      accountPrefix: settlement.accountPrefix,
      alsoAccounts: [
        ...SUPPLIER_SETTLEMENT_ACCOUNTS_BEYOND_PREFIX[settlement.side],
        ...(settlement.side === 'bank_credit' ? (options.alsoPaidFrom ?? []) : []),
      ],
      entrySide: settlement.entrySide,
      bankSide: settlement.side === 'bank_credit' || settlement.side === 'bank_debit',
    },
    windowDays,
    // The RPC refuses the SEK-booked fallback on ap_credit and bank_debit:
    // the kursdifferens verifikat is written for a skuld only.
    sekBookedAllowed: settlement.side !== 'ap_credit' && settlement.side !== 'bank_debit',
    voucher: options.voucher,
    throwOnReadError,
    log,
    logContext,
  })
  if (byEntry.size === 0) return []

  // On ap_credit another invoice's registration verifikat is no candidate:
  // it credits 244x for that invoice's own skuld. A failed read offers none.
  if (settlement.side === 'ap_credit') {
    const registrations = await registrationVerifikatIds(
      supabase,
      companyId,
      Array.from(byEntry.values()).map((v) => v.entry),
    )
    if (registrations === null) {
      log.warn('registration read failed; no ap_credit voucher candidates', logContext)
      if (throwOnReadError) throw new Error('registration read failed')
      return []
    }
    for (const entryId of registrations) byEntry.delete(entryId)
    if (byEntry.size === 0) return []
  }

  // On ap_debit the registration of a supplier's own open credit is no
  // candidate: that credit is set off. A failed read offers none.
  if (settlement.side === 'ap_debit') {
    try {
      for (const entryId of await openCreditRegistrationIds(supabase, companyId, Array.from(byEntry.keys()))) {
        byEntry.delete(entryId)
      }
    } catch (error) {
      log.warn('open credit read failed; no ap_debit voucher candidates', {
        ...logContext,
        message: error instanceof Error ? error.message : String(error),
      })
      if (throwOnReadError) throw error
      return []
    }
    if (byEntry.size === 0) return []
  }

  // On 19xx a voucher a posted payable cut-off covers is refused by the RPC
  // (LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED): not offered. A failed read offers none.
  if (settlement.side === 'bank_credit' || settlement.side === 'bank_debit') {
    let cutoffEnd: string | null
    try {
      cutoffEnd = await latestPayableCutoffEnd(supabase, companyId)
    } catch (error) {
      log.warn('cut-off read failed; no 19xx voucher candidates', {
        ...logContext,
        message: error instanceof Error ? error.message : String(error),
      })
      return []
    }
    for (const [entryId, { entry }] of byEntry) {
      if (cutoffCovers(cutoffEnd, entry.entry_date, invoice.invoice_date)) byEntry.delete(entryId)
    }
    if (byEntry.size === 0) return []
  }

  // On bank_debit (a kontantmetod credit note) money in on 19xx is a refund
  // only on a verifikat that credits one of the credit note's own cost
  // accounts, as the RPC judges it (20261222120000): never a customer
  // payment or an owner's deposit that happens to fit the amount. A failed
  // read offers none.
  // The refunded share of each voucher caps what it has left, further down.
  let refunds = new Map<string, number>()
  if (settlement.side === 'bank_debit') {
    try {
      refunds = await vouchersRefundingPurchase(supabase, invoice.id, Array.from(byEntry.keys()))
    } catch (error) {
      log.warn('refund guard read failed; no bank_debit voucher candidates', {
        ...logContext,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    for (const entryId of Array.from(byEntry.keys())) {
      if (!refunds.has(entryId)) byEntry.delete(entryId)
    }
    if (byEntry.size === 0) return []
  }

  // A credit on the owner's private funds (2018, 2893) is a payment only on a
  // verifikat that books a purchase, as the validator and the RPC judge it
  // (voucherBooksPurchase, crm#1817): never an owner's deposit or loan that
  // happens to fit the amount. Only vouchers that carry such a credit are
  // read; a 19xx credit counts as it always did. A failed read offers none of
  // them.
  const onOwnerFunds = Array.from(byEntry).filter(([, voucher]) => voucher.beyondPrefix)
  if (onOwnerFunds.length > 0) {
    let purchases = new Set<string>()
    try {
      purchases = await vouchersBookingPurchase(supabase, invoice.id, onOwnerFunds.map(([entryId]) => entryId))
    } catch (error) {
      log.warn('purchase guard read failed; no owner-funds voucher candidates', {
        ...logContext,
        message: error instanceof Error ? error.message : String(error),
      })
      if (throwOnReadError) throw error
    }
    for (const [entryId, voucher] of onOwnerFunds) {
      if (purchases.has(entryId)) continue
      // Not a purchase: only the 19xx part of the voucher settles. Through
      // the SEK-booked fallback the parts are not told apart, so it is not
      // offered.
      const bankPart = voucher.sekBooked ? 0 : roundOre(voucher.amount - (voucher.beyondPrefix?.amount ?? 0))
      if (bankPart <= AMOUNT_TOLERANCE) byEntry.delete(entryId)
      else voucher.amount = bankPart
    }
    if (byEntry.size === 0) return []
  }

  // Every payment row on a voucher counts, whichever invoice it belongs to,
  // and the candidate is scored on what the voucher has LEFT, as the RPC
  // settles it. On the 19xx side that is what keeps last month's payment of a
  // recurring invoice off this month's (a 19xx credit says "money left the
  // bank", not "this supplier was paid"); on the 244x side it is what lets one
  // verifikat pay several invoices without paying any of them twice. A voucher
  // already linked to this invoice, or with nothing left, is not a candidate.
  // The SEK-booked fallback reads the kronor voucher as the payment of this
  // invoice's whole remainder: it cannot also carry another invoice's row
  // (voucherCapacity, shared with the customer side).
  // A failed read offers none: unread, a voucher another invoice used up looks free.
  let rows: VoucherPaymentRow[]
  try {
    rows = await rowsUsingSide(supabase, companyId, settlement,
      await fetchVoucherPaymentRows(supabase, companyId, Array.from(byEntry.keys())))
  } catch (error) {
    log.warn('payment rows read failed; no voucher candidates', {
      ...logContext,
      message: error instanceof Error ? error.message : String(error),
    })
    if (throwOnReadError) throw error
    return []
  }
  let sameAccounts = new Map<string, number>()
  if (settlement.side === 'bank_debit') {
    try {
      sameAccounts = await refundedToSameAccounts(supabase, invoice.id, await refundRowsOnly(supabase, companyId, rows))
    } catch (error) {
      log.warn('refund share read failed; no bank_debit voucher candidates', {
        ...logContext,
        message: error instanceof Error ? error.message : String(error),
      })
      return []
    }
  }
  const usedByEntry = new Map<string, number>()
  for (const [entryId, voucher] of byEntry) {
    const voucherRows = rows
      .filter((r) => r.journal_entry_id === entryId)
      .map((r) => ({ invoiceId: r.supplier_invoice_id, amount: rowUseOnSide(r.amount, settlement), currency: r.currency }))
    const capacity = voucherCapacity(voucher, voucherRows, invoice.id, invoiceCurrency)
    if (capacity === null) {
      byEntry.delete(entryId)
      continue
    }
    voucher.amount = settlement.side === 'bank_debit'
      ? Math.min(capacity.left, roundOre(voucher.amount * (refunds.get(entryId) ?? 0) - (sameAccounts.get(entryId) ?? 0)))
      : capacity.left
    if (voucher.amount <= AMOUNT_TOLERANCE) {
      byEntry.delete(entryId)
      continue
    }
    usedByEntry.set(entryId, capacity.used)
  }
  if (byEntry.size === 0) return []

  const lockedPeriods = await lockedPeriodIds(
    supabase,
    Array.from(new Set(Array.from(byEntry.values()).map((v) => v.entry.fiscal_period_id))),
    log,
    logContext,
  )

  const scoreContext: VoucherScoreContext = {
    currency: invoice.currency,
    remainingAmount,
    total: onSide.total,
    dueDate: invoice.due_date,
    windowDays,
    // The ankomstnummer is Accounted's own sequence (1, 2, 3, ...): no bank or
    // source system writes it on a payment, so it counts only when the amount
    // corroborates it. All 31 arrival-number auto-links in production on 2026-09-16
    // were of the kind "14" inside "(1814)" with an unrelated amount (desk crm#64).
    references: [
      { label: 'Fakturanummer', value: invoice.supplier_invoice_number, countsWithoutAmount: true },
      { label: 'Ankomstnummer', value: invoice.arrival_number, countsWithoutAmount: false },
    ],
    counterparty: { name: invoice.supplier?.name, label: 'leverantörsnamn' },
    includeShared: options.includeShared === true,
  }
  const score = options.voucher ? scoreNamedVoucherCandidate : scoreVoucherCandidate
  const candidates: SupplierVoucherCandidate[] = []
  for (const { entry, amount, lineCurrency, sekBooked } of byEntry.values()) {
    // A share is not on offer through the SEK-booked fallback: the validator
    // and the RPC refuse one there (the kursdifferens would be a guess).
    const scored = score(entry, amount, lineCurrency, scoreContext, !sekBooked)
    if (!scored) continue
    candidates.push({
      journal_entry_id: entry.id,
      voucher_series: entry.voucher_series,
      voucher_number: entry.voucher_number,
      entry_date: entry.entry_date,
      description: entry.description,
      ap_debit_amount: roundOre(amount),
      settlement_side: settlement.side,
      currency: invoice.currency,
      ap_line_currency: lineCurrency,
      period_locked: lockedPeriods.has(entry.fiscal_period_id),
      confidence: scored.confidence,
      match_reason: sekBooked ? sekBookedReason(scored.match_reason, sekBooked.sekTotal) : scored.match_reason,
      ...voucherShareFields(amount, usedByEntry.get(entry.id) ?? 0, remainingAmount, Boolean(sekBooked)),
    })
  }
  return rankVoucherCandidates(candidates, limit)
}

export type SupplierVoucherLinkErrorCode =
  | 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND'
  | 'LINK_SI_VOUCHER_VOUCHER_NOT_FOUND'
  | 'LINK_SI_VOUCHER_NOT_POSTED'
  | 'LINK_SI_VOUCHER_NO_AP_DEBIT'
  | 'LINK_SI_VOUCHER_NO_AP_CREDIT'
  | 'LINK_SI_VOUCHER_NO_BANK_CREDIT'
  | 'LINK_SI_VOUCHER_OPEN_CREDIT'
  | 'LINK_SI_VOUCHER_NO_BANK_DEBIT'
  | 'LINK_SI_VOUCHER_FULLY_ALLOCATED'
  | 'LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED'
  | 'LINK_SI_VOUCHER_ALREADY_LINKED'
  | 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING'
  | 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_VOUCHER'
  | 'LINK_SI_VOUCHER_AMOUNT_INVALID'
  | 'LINK_SI_VOUCHER_CURRENCY_MISMATCH'
  | 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID'
  | 'LINK_SI_VOUCHER_DB_ERROR'
  | 'SI_BANK_PAYMENT_UNDER_WAY'

export type ValidateSupplierVoucherResult =
  | {
      ok: true
      /** What the voucher settles, on either side: see
       *  SupplierVoucherCandidate.ap_debit_amount. */
      apDebitAmount: number
      settlementSide: SupplierSettlementSideName
      apLineCurrency: string | null
      voucher: VoucherRow
      /** The invoice's remaining_amount after the link, with its sign:
       *  below zero on ap_credit, as the RPC writes it. */
      remainingAfter: number
      isFullyPaid: boolean
      /** The payment row's amount, with the invoice's sign. */
      paymentAmount: number
      /** What the voucher has left after this link, in the invoice's
       *  currency: for other invoices, or for a debt with no invoice here. */
      voucherRemainingAfter: number
    }
  | {
      ok: false
      code: SupplierVoucherLinkErrorCode
      details?: Record<string, unknown>
    }

/**
 * Validate that a journal entry can be linked as payment for a supplier
 * invoice, with the RPC's guards in the RPC's order, so a staged link (MCP) is
 * judged before approval the way the commit will judge it. The RPC stays the
 * authority: one guard is NOT mirrored here, the posted kontantmetod cut-off
 * (LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED), which surfaces at commit.
 *
 * `amount` is the stated share of the voucher that is this invoice's, in the
 * invoice's currency (see the module header); omitted, what the voucher has
 * left must fit inside the invoice's remainder.
 */
export async function validateVoucherForSupplierInvoiceLink(
  supabase: SupabaseClient,
  companyId: string,
  invoice: SupplierInvoice & { supplier?: Supplier },
  journalEntryId: string,
  amount?: number | null,
): Promise<ValidateSupplierVoucherResult> {
  // A stated share is a positive amount to the öre, judged first as in the RPC.
  const statedAmount = amount == null ? null : roundOre(amount)
  if (statedAmount !== null && !(Number.isFinite(statedAmount) && statedAmount > 0)) {
    return { ok: false, code: 'LINK_SI_VOUCHER_AMOUNT_INVALID', details: { amount } }
  }

  // The side first, as the RPC reads it (20261210002000): on ap_credit the
  // remainder is what the supplier still owes back, read above zero.
  const settlement = await resolveSupplierSettlementSide(supabase, companyId, invoice.id)
  const sign = settlementSign(settlement)
  const remainingAmount = storedRemaining(amountsOnSide(invoice, settlement))
  if (remainingAmount <= AMOUNT_TOLERANCE) {
    return { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID' }
  }

  const signedBankPayment = await signedBankPaymentRefusal(supabase, companyId, invoice.id)
  if (signedBankPayment) return signedBankPayment

  const { data: voucher, error: voucherError } = await supabase
    .from('journal_entries')
    .select(
      'id, voucher_series, voucher_number, entry_date, description, status, source_type, fiscal_period_id, company_id',
    )
    .eq('id', journalEntryId)
    .eq('company_id', companyId)
    .maybeSingle()

  if (voucherError && voucherError.code !== '22P02') return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: voucherError.message } }
  if (!voucher) {
    return { ok: false, code: 'LINK_SI_VOUCHER_VOUCHER_NOT_FOUND' }
  }

  const v = voucher as VoucherRow & { company_id: string }
  if (v.status !== 'posted') {
    return { ok: false, code: 'LINK_SI_VOUCHER_NOT_POSTED', details: { status: v.status } }
  }

  const onBankCredit = settlement.side === 'bank_credit'
  const noSideCode = noSideCodeFor(settlement)

  // The RPC's cut-off refusal on 19xx, judged here so no preview or approval
  // offers a link the commit refuses.
  if (settlement.side === 'bank_credit' || settlement.side === 'bank_debit') {
    let cutoffEnd: string | null
    try {
      cutoffEnd = await latestPayableCutoffEnd(supabase, companyId)
    } catch (error) {
      return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: error instanceof Error ? error.message : String(error) } }
    }
    if (cutoffCovers(cutoffEnd, v.entry_date, invoice.invoice_date)) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED',
        details: { voucher_date: v.entry_date, invoice_date: invoice.invoice_date },
      }
    }
  }

  if (EXCLUDED_SOURCE_TYPES.includes(v.source_type ?? '')) {
    return {
      ok: false,
      code: noSideCode,
      details: { source_type: v.source_type },
    }
  }

  // On ap_credit a supplier invoice's registration verifikat settles no
  // credit, as in the RPC.
  if (settlement.side === 'ap_credit') {
    const registrations = await registrationVerifikatIds(supabase, companyId, [v])
    if (registrations === null) {
      return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: 'registration read failed' } }
    }
    if (registrations.has(v.id)) {
      return {
        ok: false,
        code: noSideCode,
        details: { source_type: v.source_type, reason: 'registration_verifikat' },
      }
    }
  }

  // On ap_debit the registration of a supplier's own open credit pays no
  // other invoice, as in the RPC: the set-off settles both.
  if (settlement.side === 'ap_debit') {
    try {
      if ((await openCreditRegistrationIds(supabase, companyId, [v.id])).has(v.id)) {
        return { ok: false, code: 'LINK_SI_VOUCHER_OPEN_CREDIT', details: { source_type: v.source_type } }
      }
    } catch (error) {
      return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: error instanceof Error ? error.message : String(error) } }
    }
  }

  // `amount_in_currency` is not optional here: on a foreign invoice it is the
  // ONLY column quoted in the invoice's currency. Omitting it from the column
  // list would leave every FX line unconvertible and this guard would reject
  // vouchers it should accept.
  // Every line: the credit that makes it a refund may lie past one page.
  let lines: unknown[]
  try {
    lines = await fetchAllRows(({ from, to }) =>
      supabase
        .from('journal_entry_lines')
        .select('account_number, debit_amount, credit_amount, currency, amount_in_currency')
        .eq('journal_entry_id', journalEntryId)
        .order('id')
        .range(from, to),
    )
  } catch {
    return { ok: false, code: noSideCode }
  }
  if (lines.length === 0) return { ok: false, code: noSideCode }

  // Nullable column, non-null type: see documentCurrency(). The label guard
  // below still compares the RAW invoice.currency, so a NULL row is rejected
  // exactly as before rather than newly failing as "unconvertible".
  const invoiceCurrency = documentCurrency(invoice.currency)

  // A credit on the owner's private funds settles only on a verifikat that
  // books a purchase, as the RPC's supplier_invoice_voucher_books_purchase()
  // judges it (crm#1817). The invoice's line accounts are read only when the
  // verifikat carries such a credit and debits no cost account.
  const purchaseLines = lines as PurchaseCheckLine[]
  let booksPurchase = onBankCredit && voucherBooksPurchase(purchaseLines, [])
  const creditsOwnerFunds = purchaseLines.some(
    (line) =>
      Number(line.credit_amount) > 0 &&
      SUPPLIER_SETTLEMENT_ACCOUNTS_BEYOND_PREFIX[settlement.side].includes(line.account_number ?? ''),
  )
  if (onBankCredit && !booksPurchase && creditsOwnerFunds) {
    try {
      booksPurchase = voucherBooksPurchase(
        purchaseLines,
        await supplierInvoiceLinePostingAccounts(supabase, invoice.id),
      )
    } catch (error) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_DB_ERROR',
        details: { reason: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  let refundShare = 1
  if (settlement.side === 'bank_debit') {
    try {
      refundShare = voucherRefundShare(purchaseLines, await supplierInvoiceLinePostingAccounts(supabase, invoice.id))
    } catch (error) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_DB_ERROR',
        details: { reason: error instanceof Error ? error.message : String(error) },
      }
    }
    if (refundShare <= 0) {
      return { ok: false, code: noSideCode, details: { reason: 'no_refund_of_the_purchase' } }
    }
  }

  let apDebitTotal = 0
  let lineCurrency: string | null = null
  // A settlement-side line that carries no amount in the invoice's currency.
  // Fail CLOSED on it, UNLESS the whole matched side is genuinely SEK-booked:
  // then the fallback below mirrors the RPC's SEK-booked settlement gate
  // (migration 20260830140000), through the predicate the candidate finder
  // shares (sekBookedSettlement).
  let unconvertibleLineCurrency: string | null | undefined
  const sideLines: SettlementSideLine[] = []
  for (const raw of lines) {
    const line = raw as {
      account_number: string
      debit_amount: number | null
      credit_amount: number | null
      currency: string | null
      amount_in_currency: number | string | null
    }
    if (!settlesOnAccount(settlement, line.account_number, booksPurchase)) continue
    const rawDebit =
      Number(settlement.entrySide === 'credit' ? line.credit_amount : line.debit_amount) || 0
    sideLines.push({ currency: line.currency, amount_in_currency: line.amount_in_currency, sideSek: rawDebit })
    const debit = ledgerLineSideAmountIn(line, invoiceCurrency, settlement.entrySide)
    if (debit === null) {
      if (rawDebit > 0 && unconvertibleLineCurrency === undefined) {
        unconvertibleLineCurrency = line.currency
      }
      continue
    }
    if (debit <= 0) continue
    apDebitTotal += debit
    if (!lineCurrency) lineCurrency = line.currency
  }
  apDebitTotal = roundOre(apDebitTotal)

  if (unconvertibleLineCurrency !== undefined && statedAmount !== null) {
    // A stated share needs the voucher's side in the invoice's currency. The
    // fallback below reads a kronor voucher as the payment of the invoice's
    // WHOLE remainder and the RPC books the kursdifferens from that; the
    // kronor behind a part of it are not in the books, so a share would book
    // a kursdifferens on a guess. Answered before the fallback, as in the RPC.
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      details: {
        invoice_currency: invoice.currency,
        line_currency: unconvertibleLineCurrency,
        reason: 'amount_needs_invoice_currency',
      },
    }
  }
  if (unconvertibleLineCurrency !== undefined && (settlement.side === 'ap_credit' || settlement.side === 'bank_debit')) {
    // An invoice below zero: a kronor-only 244x credit is not read as the
    // return of its whole remainder (the kursdifferens verifikat is written
    // for a skuld only), as in the RPC.
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      details: {
        invoice_currency: invoice.currency,
        line_currency: unconvertibleLineCurrency,
        reason: 'credit_needs_invoice_currency',
      },
    }
  }
  if (unconvertibleLineCurrency !== undefined) {
    // SEK-booked settlement fallback, mirroring the RPC gate byte-for-byte
    // (sekBookedSettlement). The RPC settles the FULL remaining; on ap_debit
    // it also books the FX residual to 3960/7960 as its own verifikat, on
    // bank_credit it books nothing (no skuld was carried at the invoice
    // rate). The validation outcome only has to agree.
    const fallback = sekBookedSettlement(sideLines, invoiceCurrency, invoice.exchange_rate, remainingAmount)
    if (!fallback.eligible) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
        details:
          fallback.reason === 'fx_deviation_too_large'
            ? {
                invoice_currency: invoice.currency,
                line_currency: unconvertibleLineCurrency,
                reason: 'fx_deviation_too_large',
                expected_sek: fallback.bookedSek,
                voucher_sek: fallback.sekTotal,
              }
            : {
                invoice_currency: invoice.currency,
                line_currency: unconvertibleLineCurrency,
              },
      }
    }
    // Full-remaining settlement, exactly as the RPC computes it. lineCurrency
    // is null here (no readable line), so the label guard below passes and the
    // exceeds-remaining guard sees an equal amount.
    apDebitTotal = roundOre(remainingAmount)
  }
  const sekFallback = unconvertibleLineCurrency !== undefined

  if (apDebitTotal <= 0) {
    return { ok: false, code: noSideCode }
  }

  // Label guard, unchanged: a counterparty discriminator, not a unit check
  // (see scoreCandidate). Always passes on a foreign invoice, because only
  // same-labelled lines could be converted at all.
  const lineCurrencyEffective = lineCurrency ?? invoice.currency
  if (lineCurrencyEffective !== invoice.currency) {
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      details: {
        invoice_currency: invoice.currency,
        line_currency: lineCurrencyEffective,
      },
    }
  }

  // Capacity of the settlement side, on both sides as in the RPC: rows for
  // OTHER invoices have used part of it; this invoice's own row is the
  // already-linked guard's.
  const sideKey: SupplierSettlementSideName = settlement.side
  // Unread, what other invoices took of the voucher counts as nothing.
  let rows: VoucherPaymentRow[]
  try {
    rows = await rowsUsingSide(supabase, companyId, settlement,
      (await fetchVoucherPaymentRows(supabase, companyId, [journalEntryId])).filter(
        (r) => r.supplier_invoice_id !== invoice.id,
      ))
  } catch (error) {
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_DB_ERROR',
      details: { reason: error instanceof Error ? error.message : String(error) },
    }
  }
  if (sekFallback && rows.length > 0) {
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED',
      details: { linked_rows: rows.length },
    }
  }
  if (rows.some((r) => (r.currency ?? 'SEK') !== invoiceCurrency)) {
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      details: {
        invoice_currency: invoice.currency,
        reason: 'voucher_settles_other_currency',
      },
    }
  }
  const used = roundOre(rows.reduce((sum, r) => sum + rowUseOnSide(r.amount, settlement), 0))
  const sideTotal = apDebitTotal
  if (apDebitTotal - used <= AMOUNT_TOLERANCE) {
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED',
      details: { [sideKey]: sideTotal, already_linked: used },
    }
  }
  // From here on apDebitTotal is what the voucher has LEFT.
  apDebitTotal = roundOre(apDebitTotal - used)
  // A refund is only what the verifikat takes back of the purchase, less what
  // other credit notes on the same accounts already took, as in the RPC.
  if (settlement.side === 'bank_debit') {
    let taken: number
    try {
      taken = (await refundedToSameAccounts(supabase, invoice.id, await refundRowsOnly(supabase, companyId, rows))).get(journalEntryId) ?? 0
    } catch (error) {
      return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: error instanceof Error ? error.message : String(error) } }
    }
    apDebitTotal = Math.min(apDebitTotal, roundOre(sideTotal * refundShare - taken))
    if (apDebitTotal <= AMOUNT_TOLERANCE) {
      return { ok: false, code: 'LINK_SI_VOUCHER_FULLY_ALLOCATED', details: { [sideKey]: sideTotal, already_linked: used } }
    }
  }

  if (statedAmount === null) {
    // No stated share: nothing is split on a guess. What the voucher has left
    // must fit inside the invoice's remainder.
    if (apDebitTotal > remainingAmount + AMOUNT_TOLERANCE) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        details: { [sideKey]: apDebitTotal, remaining: roundOre(remainingAmount) },
      }
    }
  } else {
    // A stated share: bounded by the invoice's remainder and by what the
    // voucher has left. The rest of the voucher stays available.
    if (statedAmount > remainingAmount + AMOUNT_TOLERANCE) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        details: { amount: statedAmount, remaining: roundOre(remainingAmount) },
      }
    }
    if (statedAmount > apDebitTotal + AMOUNT_TOLERANCE) {
      return {
        ok: false,
        code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_VOUCHER',
        details: {
          amount: statedAmount,
          available: apDebitTotal,
          [sideKey]: sideTotal,
          already_linked: used,
        },
      }
    }
  }

  const { data: existingLinks, error: existingLinksError } = await supabase
    .from('supplier_invoice_payments')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', invoice.id)
    .eq('journal_entry_id', journalEntryId)
    .limit(1)
  if (existingLinksError) {
    return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: existingLinksError.message } }
  }
  if (existingLinks && existingLinks.length > 0) {
    return { ok: false, code: 'LINK_SI_VOUCHER_ALREADY_LINKED' }
  }

  const paymentAmount = Math.min(statedAmount ?? apDebitTotal, apDebitTotal, roundOre(remainingAmount))
  const remainingAfter = Math.max(0, roundOre(remainingAmount - paymentAmount))
  const isFullyPaid = remainingAfter <= AMOUNT_TOLERANCE

  return {
    ok: true,
    apDebitAmount: apDebitTotal,
    settlementSide: settlement.side,
    apLineCurrency: lineCurrency,
    voucher: v,
    // With the invoice's sign, as the RPC answers them.
    // (`|| 0`: no -0 on a settled credit.)
    remainingAfter: roundOre(sign * remainingAfter) || 0,
    isFullyPaid,
    paymentAmount: roundOre(sign * paymentAmount) || 0,
    voucherRemainingAfter: roundOre(apDebitTotal - paymentAmount),
  }
}

export interface LinkSupplierInvoiceToVoucherParams {
  /**
   * Set only by the provider-migration pass (bulk-reconcile-supplier-
   * vouchers.ts): its invoices' registrations arrived with the imported SIE
   * journal, unlinked, so a missing link does not mean unbooked there and the
   * registration is never booked a second time. Every other caller leaves it
   * unset, and a deferring company's unbooked invoice is booked first.
   */
  registrationInLedger?: boolean
  supplierInvoiceId: string
  journalEntryId: string
  notes?: string
  /** The share of the voucher that is this invoice's, in the invoice's
   *  currency. Omitted: what the voucher has left must fit inside the
   *  invoice's remainder (see the module header). */
  amount?: number
  /** Why the pair is linked, on a door no person chose it on. Left out: the
   *  caller named this verifikat for this invoice. */
  linkBasis?: ScopeFreeLinkBasis
}

export interface LinkSupplierInvoiceToVoucherResult {
  paymentId: string
  invoiceStatus: 'paid' | 'partially_paid'
  paidAmount: number
  remainingAmount: number
  paymentAmount: number
  journalEntryId: string
  /** What the voucher has left after this link, in the invoice's currency;
   *  null from a database that predates migration 20261011153000. */
  voucherRemaining: number | null
  /** Bank transaction auto-reconciled to the linked voucher, if exactly one
   *  unbooked line matched it; null when nothing was safely linkable. */
  reconciledTransactionId: string | null
  /** The registration verifikat this link booked first (defer_invoice_booking), else null. */
  registrationJournalEntryId: string | null
}

/**
 * Atomically link an existing posted verifikat as payment for a supplier
 * invoice. Inserts a supplier_invoice_payments row pointing at the JE, advances
 * the invoice's paid_amount / remaining_amount, and emits supplier_invoice.paid
 * when the link settles the invoice in full.
 *
 * Re-validates inside the same call to defend against stage→commit drift.
 */
interface RpcLinkOk {
  ok: true
  payment_id: string
  invoice_status: 'paid' | 'partially_paid'
  paid_amount: number
  remaining_amount: number
  payment_amount: number
  journal_entry_id: string
  currency: string
  voucher_remaining?: number | null
}

interface RpcLinkErr {
  ok: false
  code: SupplierVoucherLinkErrorCode
  details?: Record<string, unknown>
}

export async function linkSupplierInvoiceToVoucher(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: LinkSupplierInvoiceToVoucherParams,
): Promise<
  | { ok: true; result: LinkSupplierInvoiceToVoucherResult }
  // A link refusal, or the Bokför step's code when the registration the link
  // books first was refused (details.registration_first).
  | { ok: false; code: SupplierVoucherLinkErrorCode | RegistrationFirstRefusal['code']; details?: Record<string, unknown> }
> {
  const signedBankPayment = await signedBankPaymentRefusal(supabase, companyId, params.supplierInvoiceId)
  if (signedBankPayment) return signedBankPayment

  // Faktureringsmetoden with defer_invoice_booking: an invoice registered
  // without its verifikat is booked first by the Bokför step, so the linked
  // voucher's 244x debit clears a skuld the ledger carries
  // (lib/supplier-invoices/registration-first.ts). The link is validated
  // first, so neither refusal leaves the registration booked.
  let registrationJournalEntryId: string | null = null
  if (!params.registrationInLedger) {
    const registration = await bookRegistrationBeforeVoucherLink(supabase, userId, companyId, params)
    if (!registration.ok) return registration
    registrationJournalEntryId = registration.journalEntryId
  }

  // All validation + writes happen inside link_supplier_invoice_to_voucher
  // (PL/pgSQL). The function locks the invoice row, validates the voucher,
  // and applies UPDATE + INSERT in a single PG transaction so a failure on
  // either rolls back automatically. The previous TS implementation did
  // UPDATE-then-INSERT with a manual rollback that could overwrite a
  // concurrent sibling's successful write: PR #602 review fix.
  // The posting port (its SQL step): a foreign-currency invoice can get a
  // kursdifferens verifikat from the RPC, so its payment event is recorded
  // first and the RPC links it to that draft before the number is drawn
  // (when the link posts none, the event stays unlinked). Off: nothing is
  // read or built and the RPC is called as before.
  let businessEvents: SqlBusinessEventLink | undefined
  try {
    businessEvents = await postingPort.recordEventsForSql({
      supabase,
      companyId,
      events: () =>
        voucherLinkEvents(supabase, companyId, {
          side: 'supplier',
          invoiceId: params.supplierInvoiceId,
          journalEntryId: params.journalEntryId,
          amount: params.amount,
          linkBasis: params.linkBasis,
        }),
    })
  } catch (err) {
    // strict: an event that could not be recorded stops the link before any number.
    log.error('link_supplier_invoice_to_voucher business event not recorded (strict)', err, {
      companyId,
      supplierInvoiceId: params.supplierInvoiceId,
    })
    return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: err instanceof Error ? err.message : String(err) } }
  }

  // Through the engine door (commitSupplierInvoiceVoucherLink, reached
  // through the posting port), which announces the kursdifferens verifikat the
  // RPC posts for a foreign-currency invoice with journal_entry.committed.
  const { data, error } = await postingPort.commitSqlPosting({
    supabase,
    companyId,
    userId,
    fn: 'link_supplier_invoice_to_voucher',
    args: [
      {
        supplierInvoiceId: params.supplierInvoiceId,
        journalEntryId: params.journalEntryId,
        notes: params.notes ?? null,
        amount: params.amount ?? null,
        ...(params.linkBasis ? { linkBasis: params.linkBasis } : {}),
        ...(businessEvents ? { businessEvents } : {}),
      },
    ],
  })

  if (error) {
    log.error('link_supplier_invoice_to_voucher RPC error', {
      companyId,
      userId,
      supplierInvoiceId: params.supplierInvoiceId,
      journalEntryId: params.journalEntryId,
      message: error.message,
    })
    return {
      ok: false,
      code: 'LINK_SI_VOUCHER_DB_ERROR',
      details: { reason: error.message },
    }
  }

  const result = data as RpcLinkOk | RpcLinkErr | null
  if (!result) {
    return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: 'empty RPC response' } }
  }
  if (!result.ok) {
    return { ok: false, code: result.code, details: result.details }
  }

  const reconciledTransactionId = await afterSupplierInvoiceLinked(supabase, companyId, userId, {
    supplierInvoiceId: params.supplierInvoiceId,
    journalEntryId: params.journalEntryId,
    invoiceStatus: result.invoice_status,
    paymentAmount: result.payment_amount,
  })

  return {
    ok: true,
    result: {
      paymentId: result.payment_id,
      invoiceStatus: result.invoice_status,
      paidAmount: result.paid_amount,
      remainingAmount: result.remaining_amount,
      paymentAmount: result.payment_amount,
      journalEntryId: result.journal_entry_id,
      voucherRemaining: result.voucher_remaining ?? null,
      reconciledTransactionId,
      registrationJournalEntryId,
    },
  }
}

/**
 * What follows a committed link of a supplier invoice to a verifikat: the
 * paid event, the invoice's document on its verifikat, the bank row the
 * verifikat books (answered, null when none) and the suggestions that still
 * point at a settled invoice. Never undoes the link: each step only logs.
 */
export async function afterSupplierInvoiceLinked(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  link: { supplierInvoiceId: string; journalEntryId: string; invoiceStatus: string; paymentAmount: number },
): Promise<string | null> {
  // Fetch the now-updated invoice for event emission. Lightweight; the RPC
  // committed before this read so the row reflects post-link state.
  // select('*') is intentional: the supplier_invoice.paid event payload is
  // typed as `supplierInvoice: SupplierInvoice` in lib/events/types.ts, so
  // narrowing here would either break the subscriber contract or require a
  // separate event payload type. The event stays in-process (eventBus is a
  // module-level singleton) and any consumer subscribing to this event
  // legitimately needs the full invoice context for downstream reminders
  // and audit-log routing. PR #602 compliance review note documented.
  const { data: invoice, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('*')
    .eq('id', link.supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  // The link has committed: a failed read only costs the event, so it is said in the log.
  if (invoiceError) {
    log.error('voucher link committed, but the supplier invoice could not be read: supplier_invoice.paid not emitted', invoiceError, {
      companyId,
      supplierInvoiceId: link.supplierInvoiceId,
    })
  }

  // supplier_invoice.paid only when this link settled the invoice in full: a
  // partial link leaves money owed. The RPC locks the row and refuses an
  // invoice that is not open, so its 'paid' is this call's transition.
  // Best-effort: an emit failure is logged by the helper (ISO 27001:2022
  // A.8.15 / OWASP V16) and never blocks the committed link.
  if (invoice) {
    await emitSupplierInvoicePaidIfSettled({
      newStatus: link.invoiceStatus,
      supplierInvoice: invoice as SupplierInvoice,
      paymentAmount: link.paymentAmount,
      userId,
      companyId,
    })
  }

  // Anchor the invoice's retained document to its verifikat when it is still
  // floating (kontantmetoden with no registration verifikat), exactly as the
  // mark-paid and match routes do. Otherwise it waited for the daily sweep.
  // Idempotent and never throws: the link has already committed.
  await anchorSupplierInvoiceDocument(supabase, companyId, link.supplierInvoiceId)

  // Close the loop on the bank feed: the link above only advanced the supplier
  // invoice, leaving the bank transaction that paid it in the Transactions
  // inbox. Reconcile it to the same verifikat when unambiguous. Best-effort:
  // the link has already committed.
  let reconciledTransactionId: string | null = null
  try {
    const recon = await autoReconcileTransactionForLinkedVoucher(
      supabase,
      companyId,
      userId,
      link.journalEntryId,
      { supplierInvoiceId: link.supplierInvoiceId },
    )
    reconciledTransactionId = recon?.linkedTransactionId ?? null
  } catch (err) {
    log.warn('auto-reconcile of bank transaction after supplier voucher link failed (non-blocking)', {
      companyId,
      supplierInvoiceId: link.supplierInvoiceId,
      journalEntryId: link.journalEntryId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }

  // The invoice is settled, so every transaction still carrying a suggestion
  // pointer at it is dead: retire them (issue #1259). No exceptTransactionId:
  // the reconciled row (if any) has already had its own hint cleared by the
  // auto-reconcile tag update, so nothing here needs preserving.
  if (link.invoiceStatus === 'paid') {
    await clearSettledInvoiceSuggestions(
      supabase,
      companyId,
      'supplier_invoice',
      link.supplierInvoiceId,
    )
  }

  return reconciledTransactionId
}

/**
 * The registration-first step of a voucher link. When the invoice must be
 * booked first, validates the link (the RPC re-checks it) and runs the Bokför
 * step; a no-op otherwise, with no read beyond the company setting.
 */
async function bookRegistrationBeforeVoucherLink(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  params: LinkSupplierInvoiceToVoucherParams,
): Promise<
  | { ok: true; journalEntryId: string | null }
  | { ok: false; code: string; details?: Record<string, unknown> }
> {
  const opCtx = { supabase, companyId, userId, log }
  const plan = await planRegistrationBeforeSettlementById(opCtx, params.supplierInvoiceId)
  if (!plan.ok) return linkRefusal(plan)
  if (!plan.required) return { ok: true, journalEntryId: null }

  const { data: row, error } = await supabase
    .from('supplier_invoices')
    .select(
      'id, supplier_invoice_number, arrival_number, status, currency, total, paid_amount, remaining_amount, invoice_date, due_date, paid_at, exchange_rate, supplier_id, supplier:suppliers(id, name)',
    )
    .eq('id', params.supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, code: 'LINK_SI_VOUCHER_DB_ERROR', details: { reason: error.message } }
  if (!row) return { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND' }
  const invoice = row as unknown as SupplierInvoice & { supplier?: Supplier }

  const validation = await validateVoucherForSupplierInvoiceLink(
    supabase,
    companyId,
    invoice,
    params.journalEntryId,
    params.amount,
  )
  if (!validation.ok) return { ok: false, code: validation.code, details: validation.details }

  const booked = await bookRegistrationBeforeSettlement(opCtx, plan)
  if (!booked.ok) return linkRefusal(booked)
  return { ok: true, journalEntryId: booked.bookedHere ? booked.journalEntryId : null }
}

/** A registration refusal as a link refusal: a typed bookkeeping error answers with its own code. */
function linkRefusal(refusal: RegistrationFirstRefusal): { ok: false; code: string; details?: Record<string, unknown> } {
  const errorCode = (refusal.error as { code?: unknown } | null | undefined)?.code
  return {
    ok: false,
    code: typeof errorCode === 'string' ? errorCode : refusal.code,
    details: refusal.details,
  }
}

// ── Helpers ─────────────────────────────────────────────────

/** Every payment row pointing at the given vouchers, whichever invoice it
 *  belongs to. Chunked: a candidate list can outgrow one request URL. Throws
 *  when a read fails. */
async function fetchVoucherPaymentRows(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: string[],
): Promise<VoucherPaymentRow[]> {
  const rows: VoucherPaymentRow[] = []
  for (let i = 0; i < journalEntryIds.length; i += PAYMENT_ROW_CHUNK) {
    const { data, error } = await supabase
      .from('supplier_invoice_payments')
      .select('journal_entry_id, supplier_invoice_id, amount, currency')
      .eq('company_id', companyId)
      .in('journal_entry_id', journalEntryIds.slice(i, i + PAYMENT_ROW_CHUNK))
    if (error) throw dbError(error, 'payment rows on the vouchers')
    rows.push(...((data ?? []) as VoucherPaymentRow[]))
  }
  return rows
}

/**
 * A signed bank payment still executes: settling the invoice against a verifikat
 * beside it pays the supplier twice, the same refusal as mark-paid (crm#1243).
 * Linked verifikat are not that payment: the bank match is, and it stays open.
 */
async function signedBankPaymentRefusal(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
): Promise<{ ok: false; code: 'SI_BANK_PAYMENT_UNDER_WAY'; details: Record<string, unknown> } | null> {
  const signedBankPayment = await findSignedBankPayment(supabase, companyId, supplierInvoiceId)
  if (!signedBankPayment) return null
  return { ok: false, code: 'SI_BANK_PAYMENT_UNDER_WAY', details: signedBankPaymentDetails(signedBankPayment) }
}
