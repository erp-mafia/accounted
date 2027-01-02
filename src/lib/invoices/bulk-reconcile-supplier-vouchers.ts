/**
 * Bulk reconcile supplier invoices to already-posted GL payment vouchers.
 *
 * Context: when a company is migrated from another system (e.g. Fortnox via the
 * arcim-migration extension), the general ledger: including the bank-payment
 * vouchers that settle accounts payable (Dr 2440 / Cr 1930): is imported
 * separately via SIE. Supplier invoices are imported as standalone
 * `supplier_invoices` rows with NO link to those vouchers (the entity mapper
 * never sets `payment_journal_entry_id`). Only open Fortnox invoices are
 * imported by default, so an invoice whose payment was booked in the source GL but
 * never registered against the leverantörsfaktura object arrives here as an
 * open payable. Once its due date passes the nightly cron flips it to
 * `overdue`: even though the settling voucher already exists in the GL.
 *
 * This pass links each open payable to its matching posted voucher (reusing the
 * exact same matcher + RPC behind the manual "Markera som betald → Befintlig
 * verifikation" UI flow), so genuinely-settled invoices show as paid instead of
 * falsely overdue. It NEVER creates, edits, or deletes a journal entry: it only
 * inserts a `supplier_invoice_payments` row pointing at the existing voucher and
 * advances the invoice's paid/remaining/status (all via the atomic
 * `link_supplier_invoice_to_voucher` RPC).
 *
 * Safety: auto-linking is intentionally conservative. A voucher is linked
 * automatically only when the match is unambiguous (see AUTO_LINK_* constants
 * and the uniqueness rules below). Everything else is surfaced for manual review
 * rather than guessed at. The function is idempotent and order-independent: it
 * can be re-run any time after both halves of a migration exist.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { roundOre } from '@/lib/money'
import {
  findMatchingVouchersForSupplierInvoice,
  linkSupplierInvoiceToVoucher,
  type SupplierVoucherCandidate,
} from './supplier-voucher-matching'
import { CONFIDENCE } from './invoice-matching'
import { counterpartySearchTerms } from './duplicate-payment-guard'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isOverduePayable } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import type { SupplierInvoice, Supplier } from '@/types'
import { MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { ScopeFreeLinkBasis } from '@/lib/links/link-basis'
import { readRejectedInvoicesOfVouchers } from '@/lib/reconciliation/rejected-pairs'

const log = createLogger('bulk-reconcile-supplier-vouchers')

/**
 * Minimum confidence for an UNATTENDED auto-link. 0.95 = a reference hit whose
 * amount settles the invoice (0.99) or exact-remaining-amount AND supplier-name
 * corroboration (0.95, the whole name: voucherNamesSupplier). A reference with another amount (0.90) and amount-only
 * matches (0.80, even with the +0.05 date bump → 0.85) are deliberately
 * excluded: the first is at best a partial payment a person should confirm,
 * the second collides on round amounts.
 */
const AUTO_LINK_MIN_CONFIDENCE = 0.95
/**
 * Required confidence gap between the top candidate and the runner-up. A near
 * tie means two vouchers look equally plausible → not safe to auto-pick. A
 * margin (not exact equality) absorbs the ±0.05 date-proximity perturbation.
 */
const AUTO_LINK_MIN_MARGIN = 0.1
/**
 * The rule that cleared AUTO_LINK_MIN_CONFIDENCE. Only a reference hit reaches
 * OCR_REFERENCE_MATCH, the date bump stops below it; what else clears the bar
 * is the exact amount with the supplier's name.
 */
function autoLinkBasis(confidence: number): ScopeFreeLinkBasis {
  return confidence >= CONFIDENCE.OCR_REFERENCE_MATCH ? 'rule_ocr_reference' : 'rule_counterparty'
}

/** What separates words, on both sides of voucherNamesSupplier. */
const WORD_SEPARATORS = /[^A-Za-z0-9À-ɏ]+/g

/**
 * Whether the voucher text names the supplier in full: every distinctive word
 * of its name (counterpartySearchTerms: three characters or more, legal forms
 * dropped) stands in the text as a word of its own.
 *
 * The scorer's name corroboration is any one word of the name anywhere in the
 * text. That is a fair hint for a person choosing in the picker, but no reason
 * to link with nobody looking: a town or trade word is shared by unrelated
 * suppliers, and another supplier's payment of the same amount, whose text
 * named the same town, read as this supplier's (crm#1648). An exact amount
 * with the name only in part stays a candidate for review.
 */
export function voucherNamesSupplier(
  supplierName: string | null | undefined,
  description: string | null | undefined,
): boolean {
  if (!supplierName || !description) return false
  const terms = counterpartySearchTerms(supplierName.replace(WORD_SEPARATORS, ' '))
  if (terms.length === 0) return false
  const words = new Set(description.toLowerCase().split(WORD_SEPARATORS))
  return terms.every((term) => words.has(term))
}
/** 0.5 öre: mirrors the tolerance used across the matching/RPC paths. */
const AMOUNT_TOLERANCE = 0.005
/** Safety cap on invoices processed in a single run (Vercel 300s budget). */
const DEFAULT_MAX_INVOICES = 2000

type ReconcileInvoiceRow = SupplierInvoice & {
  is_credit_note?: boolean | null
  supplier?: { id: string; name: string } | null
}

export type ReconcileReviewReason =
  | 'overdue_unpaid' // source confirms outstanding balance after the due date
  | 'multiple_candidates' // ≥2 candidates within the auto-link margin
  | 'low_confidence' // best candidate below AUTO_LINK_MIN_CONFIDENCE
  | 'amount_exceeds_remaining' // best candidate would overpay the invoice
  | 'voucher_contested' // one voucher is the top pick for >1 invoice, or RPC rejected
  | 'paid_before_invoice' // every candidate is dated before the invoice (PH 241)
  | 'names_other_invoice' // every candidate cites another invoice's number (PH 264)
  | 'dismissed_for_bank_row' // a person has said the best candidate's bank row did not pay the invoice

export interface ReconcileLink {
  supplier_invoice_id: string
  supplier_invoice_number: string | null
  journal_entry_id: string
  payment_amount: number
  invoice_status: 'paid' | 'partially_paid'
  confidence: number
  match_reason: string
  /** The rule that chose the pair. A dry run's plan carries it to the provider migration's settle phase. */
  link_basis: ScopeFreeLinkBasis
}

export interface ReconcileReviewItem {
  supplier_invoice_id: string
  supplier_invoice_number: string | null
  reason: ReconcileReviewReason
  candidates: SupplierVoucherCandidate[]
}

export interface ReconcileResult {
  /** Open payables considered (after credit-note / zero-remaining filtering). */
  scanned: number
  /** Invoices auto-linked to a voucher (or that would be, when dryRun). */
  autoLinked: number
  /** Uncertain payment matches or source-confirmed overdue balances needing review. */
  ambiguous: number
  /** Invoices left open without a voucher, including source-confirmed unpaid invoices. */
  unmatched: number
  /** True when more payables existed than `maxInvoices` and the rest were skipped. */
  capped: boolean
  links: ReconcileLink[]
  review: ReconcileReviewItem[]
}

export interface ReconcileOptions {
  supabase: SupabaseClient
  companyId: string
  /** Real user id: written onto the supplier_invoice_payments row + emitted event. */
  userId: string
  /** Compute the plan without writing. Default false. */
  dryRun?: boolean
  /** Max invoices to process in one run. Default 2000. */
  maxInvoices?: number
  /** A durable import's current batch. Omitted preserves the maintenance scan. */
  invoiceIds?: string[]
  /** Provider-confirmed open balances: retain them, review only once overdue. */
  sourceUnpaidInvoiceIds?: readonly string[]
  /**
   * For a plan that is settled later (the provider migration's settle phase):
   * `links` holds every invoice's claim, also one that rivals another invoice
   * of this run or that a person has dismissed, so it still counts against
   * invoices planned in other batches. Whoever settles the plan refuses a
   * verifikat with more than one claim, and asks readRejectedInvoicesOfVouchers
   * itself. Only with dryRun.
   */
  keepClaims?: boolean
  onProgress?: (done: number, total: number) => void
}

const SELECT_COLUMNS =
  'id, supplier_invoice_number, fortnox_number, arrival_number, status, currency, total, paid_amount, remaining_amount, invoice_date, due_date, paid_at, exchange_rate, supplier_id, is_credit_note, supplier:suppliers(id, name)'

/**
 * A voucher dated before the invoice cannot be its payment: the debt did not
 * exist yet. With a recurring supplier (the same amount every month) last
 * month's payment, already settling last month's invoice in the source
 * system, scores as this invoice's exact amount and name (PH 241: 79 of 130
 * auto-links in production on 2026-11-03). An unattended link never takes one; a
 * person still can, from the review list.
 */
export function paidBeforeInvoice(
  candidate: Pick<SupplierVoucherCandidate, 'entry_date'>,
  invoice: { invoice_date?: string | null },
): boolean {
  return !!invoice.invoice_date && candidate.entry_date < invoice.invoice_date
}

/** The number a Fortnox payment voucher cites last in its text: "Levbet Leverantör AB (487)". */
export function citedInvoiceNumber(description: string | null | undefined): string | null {
  return /\((\d+)\)\s*$/.exec(description ?? '')?.[1] ?? null
}

/** Bokio SIE descriptions name the supplier invoice between spaced separators. */
const BOKIO_INVOICE_NUMBER = /^Leverantörsfaktura:\s+.+?\s+-\s+([A-Za-z0-9][A-Za-z0-9/-]*)\s+-/i

/**
 * Whether the voucher text cites another invoice than this one. Fortnox ends
 * a payment voucher's text with its own number for the invoice it paid, and an
 * invoice imported from Fortnox keeps that number (fortnox_number). A
 * recurring supplier's payment of an earlier invoice, same amount and same
 * name, dated after this invoice arrived, passes every other check and marked
 * an unpaid invoice as paid (PH 264). A voucher that cites another number is
 * that invoice's payment; an unattended link never takes it, a person still
 * can, from the review list. Bokio SIE uses the supplier invoice number
 * between spaced separators instead. No number on either side decides nothing.
 */
export function citesOtherInvoice(
  candidate: Pick<SupplierVoucherCandidate, 'description'>,
  invoice: { fortnox_number?: string | null; supplier_invoice_number?: string | null },
): boolean {
  const text = candidate.description ?? ''
  const bokioNumber = BOKIO_INVOICE_NUMBER.exec(text)?.[1]
  // Fortnox cites its internal number; Bokio cites the supplier invoice number.
  // Keep these namespaces separate even when both happen to be present.
  const own = (bokioNumber ? invoice.supplier_invoice_number : invoice.fortnox_number)?.trim()
  const cited = bokioNumber ?? citedInvoiceNumber(text)
  return !!own && !!cited && cited !== own
}

/**
 * The invoice's outstanding balance, in the INVOICE's currency (total /
 * paid_amount / remaining_amount are all quoted there; *_sek carries the SEK
 * equivalent). Every amount comparison below pairs this with
 * `SupplierVoucherCandidate.ap_debit_amount`, which the matcher also quotes in
 * the invoice's currency. Both sides must stay in that unit: the ledger's
 * debit_amount is ALWAYS SEK, so a candidate that leaked the raw column here
 * would compare a SEK figure against a foreign remainder and auto-link the
 * wrong voucher at the wrong amount.
 */
function remainingOf(inv: ReconcileInvoiceRow): number {
  if (typeof inv.remaining_amount === 'number') return Math.max(0, inv.remaining_amount)
  return Math.max(0, roundOre(inv.total - (inv.paid_amount ?? 0)))
}

/**
 * Link open supplier-invoice payables to their matching already-posted GL
 * vouchers. See file header for the full rationale and guarantees.
 */
export async function reconcileSupplierInvoiceVouchers(
  opts: ReconcileOptions,
): Promise<ReconcileResult> {
  const { supabase, companyId, userId, dryRun = false } = opts
  const maxInvoices = opts.maxInvoices ?? DEFAULT_MAX_INVOICES
  const sourceUnpaid = new Set(opts.sourceUnpaidInvoiceIds)
  const today = todayIsoStockholm()

  const result: ReconcileResult = {
    scanned: 0,
    autoLinked: 0,
    ambiguous: 0,
    unmatched: 0,
    capped: false,
    links: [],
    review: [],
  }

  // 1. Open payables with an outstanding balance, excluding credit notes.
  //    Deterministic order so re-runs and the cross-invoice uniqueness pass are
  //    stable. Fully-paid invoices ('paid') are excluded by the status filter,
  //    making re-runs naturally idempotent.
  const invoices = await fetchAllRows<ReconcileInvoiceRow>(
    ({ from, to }) => {
      let query = supabase
        .from('supplier_invoices')
        .select(SELECT_COLUMNS)
        .eq('company_id', companyId)
        .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
      if (opts.invoiceIds) query = query.in('id', opts.invoiceIds)
      return query
        .order('due_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{
        // The `supplier:suppliers(id, name)` join makes PostgREST infer `supplier`
        // as an array; ReconcileInvoiceRow models the runtime single-object shape.
        data: ReconcileInvoiceRow[] | null
        error: { message: string } | null
      }>
    },
  )

  const payables = invoices.filter(
    (inv) => !inv.is_credit_note && remainingOf(inv) > AMOUNT_TOLERANCE,
  )

  const toProcess = payables.slice(0, maxInvoices)
  if (payables.length > maxInvoices) {
    result.capped = true
    log.warn('reconcile capped to maxInvoices: remaining payables left for a later run', {
      companyId,
      totalPayables: payables.length,
      cap: maxInvoices,
    })
  }

  // 2. Pre-load every voucher already consumed as a supplier payment (for ANY
  //    invoice in the company). The matcher and the RPC let one voucher pay
  //    several invoices up to what it holds (20261011153000); an UNATTENDED
  //    link never shares a voucher, so exclusivity is enforced here.
  const existingPayments = opts.invoiceIds ? [] : await fetchAllRows<{ journal_entry_id: string | null }>(({ from, to }) =>
    supabase
      .from('supplier_invoice_payments')
      .select('journal_entry_id')
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .range(from, to),
  )
  const consumedVouchers = new Set(
    existingPayments
      .map((p) => p.journal_entry_id)
      .filter((id): id is string => !!id),
  )

  // 3. Per-invoice candidate gathering (read-only). Decide auto-eligibility.
  interface Plan {
    invoice: ReconcileInvoiceRow
    candidates: SupplierVoucherCandidate[]
    top?: SupplierVoucherCandidate
  }
  const autoCandidatePlans: Plan[] = []

  for (const invoice of toProcess) {
    result.scanned++
    if (sourceUnpaid.has(invoice.id)) {
      // Use the current local balance/status, not just the source snapshot:
      // a payment recorded since import must not be turned back into a warning.
      if (isOverduePayable(invoice, today)) {
        result.ambiguous++
        result.review.push({ supplier_invoice_id: invoice.id,
          supplier_invoice_number: invoice.supplier_invoice_number ?? null,
          reason: 'overdue_unpaid', candidates: [] })
      } else {
        result.unmatched++
      }
      continue
    }
    const candidates = await findMatchingVouchersForSupplierInvoice(
      supabase,
      companyId,
      invoice as unknown as SupplierInvoice & { supplier?: Supplier },
      { limit: 5 },
    )
    if (opts.invoiceIds) {
      // A durable batch must not scan every historical payment in the company.
      // Check only its (at most five per invoice) proposed vouchers, with one
      // bounded existence read each so duplicated old payments cannot truncate
      // the result and hide another consumed voucher.
      await Promise.all(candidates.map(async candidate => {
        const { data, error } = await supabase.from('supplier_invoice_payments')
          .select('journal_entry_id').eq('company_id', companyId)
          .eq('journal_entry_id', candidate.journal_entry_id).limit(1)
        if (error) throw new Error(error.message)
        if (data?.length) consumedVouchers.add(candidate.journal_entry_id)
      }))
    }
    // Drop vouchers already used elsewhere in the company.
    const fresh = candidates.filter((c) => !consumedVouchers.has(c.journal_entry_id))

    if (fresh.length === 0) {
      result.unmatched++
      continue
    }

    // Only a voucher dated on or after the invoice can be its payment.
    const datable = fresh.filter((c) => !paidBeforeInvoice(c, invoice))
    if (datable.length === 0) {
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: invoice.id,
        supplier_invoice_number: invoice.supplier_invoice_number ?? null,
        reason: 'paid_before_invoice',
        candidates: fresh,
      })
      continue
    }

    // Nor can a voucher that cites another invoice's number.
    const citing = datable.filter((c) => !citesOtherInvoice(c, invoice))
    if (citing.length === 0) {
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: invoice.id,
        supplier_invoice_number: invoice.supplier_invoice_number ?? null,
        reason: 'names_other_invoice',
        candidates: fresh,
      })
      continue
    }

    const top = citing[0]
    const runnerUp = citing[1]
    const remaining = remainingOf(invoice)

    // Below a reference hit, what cleared the bar is the exact amount with the
    // supplier's name: the whole name, not one word of it (voucherNamesSupplier).
    const confidentEnough = top.confidence >= AUTO_LINK_MIN_CONFIDENCE
      && (top.confidence >= CONFIDENCE.OCR_REFERENCE_MATCH
        || voucherNamesSupplier(invoice.supplier?.name, top.description))
    const clearMargin = !runnerUp || top.confidence - runnerUp.confidence >= AUTO_LINK_MIN_MARGIN
    // The RPC rejects a voucher whose AP debit exceeds the remaining amount; a
    // total-amount match on a partly paid invoice could trip this, so screen
    // it out here.
    // Both sides are in the invoice's currency (see remainingOf).
    const amountFits = top.ap_debit_amount <= remaining + AMOUNT_TOLERANCE

    if (confidentEnough && clearMargin && amountFits) {
      autoCandidatePlans.push({ invoice, candidates: fresh, top })
    } else {
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: invoice.id,
        supplier_invoice_number: invoice.supplier_invoice_number ?? null,
        reason: !confidentEnough
          ? 'low_confidence'
          : !amountFits
            ? 'amount_exceeds_remaining'
            : 'multiple_candidates',
        candidates: fresh,
      })
    }
  }

  // 4. Cross-invoice uniqueness: if one voucher is the top auto-pick for more
  //    than one invoice (e.g. two identical 5 000 kr invoices both grabbing the
  //    same 5 000 kr voucher), auto-link NONE of them: demote all to review.
  //    A plan that keeps its claims leaves this to the settle phase, which sees
  //    the claims of every batch.
  const keepClaims = dryRun && opts.keepClaims === true
  const claimsByVoucher = new Map<string, Plan[]>()
  for (const plan of autoCandidatePlans) {
    const key = plan.top!.journal_entry_id
    const arr = claimsByVoucher.get(key) ?? []
    arr.push(plan)
    claimsByVoucher.set(key, arr)
  }

  const safePlans: Plan[] = []
  for (const claimants of claimsByVoucher.values()) {
    if (claimants.length === 1 || keepClaims) {
      safePlans.push(...claimants)
    } else {
      for (const c of claimants) {
        result.ambiguous++
        result.review.push({
          supplier_invoice_id: c.invoice.id,
          supplier_invoice_number: c.invoice.supplier_invoice_number ?? null,
          reason: 'voucher_contested',
          candidates: c.candidates,
        })
      }
    }
  }

  // 5. Link the unambiguous plans. Deterministic order; respect exclusivity
  //    across the batch via consumedVouchers.
  safePlans.sort(
    (a, b) =>
      (a.invoice.due_date ?? '').localeCompare(b.invoice.due_date ?? '') ||
      a.invoice.id.localeCompare(b.invoice.id),
  )

  // What a person has dismissed for a verifikat's bank row is never linked to
  // that verifikat here. Asked after the uniqueness rules, so a dismissal only
  // ever takes a link away and settles no tie. A failed read stops the run
  // before the first link.
  const dismissed = keepClaims
    ? null
    : await readRejectedInvoicesOfVouchers(
        supabase,
        companyId,
        safePlans.map((plan) => plan.top!.journal_entry_id),
      )

  let done = 0
  for (const plan of safePlans) {
    const top = plan.top!
    const remaining = remainingOf(plan.invoice)

    // Defensive: a voucher consumed earlier in THIS batch is off-limits.
    if (consumedVouchers.has(top.journal_entry_id)) {
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: plan.invoice.id,
        supplier_invoice_number: plan.invoice.supplier_invoice_number ?? null,
        reason: 'voucher_contested',
        candidates: plan.candidates,
      })
      continue
    }

    if (dismissed?.get(top.journal_entry_id)?.has(plan.invoice.id)) {
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: plan.invoice.id,
        supplier_invoice_number: plan.invoice.supplier_invoice_number ?? null,
        reason: 'dismissed_for_bank_row',
        candidates: plan.candidates,
      })
      continue
    }

    const linkBasis = autoLinkBasis(top.confidence)

    if (dryRun) {
      const willBeFullyPaid = top.ap_debit_amount >= remaining - AMOUNT_TOLERANCE
      result.autoLinked++
      result.links.push({
        supplier_invoice_id: plan.invoice.id,
        supplier_invoice_number: plan.invoice.supplier_invoice_number ?? null,
        journal_entry_id: top.journal_entry_id,
        payment_amount: Math.min(top.ap_debit_amount, remaining),
        invoice_status: willBeFullyPaid ? 'paid' : 'partially_paid',
        confidence: top.confidence,
        match_reason: top.match_reason,
        link_basis: linkBasis,
      })
      // A kept claim is one of several, so it consumes nothing.
      if (!keepClaims) consumedVouchers.add(top.journal_entry_id)
      done++
      opts.onProgress?.(done, safePlans.length)
      continue
    }

    const outcome = await linkSupplierInvoiceToVoucher(supabase, userId, companyId, {
      // A migrated invoice's registration came in with the SIE journal: never book it again.
      registrationInLedger: true,
      supplierInvoiceId: plan.invoice.id,
      journalEntryId: top.journal_entry_id,
      notes: `Auto-länkad vid avstämning (${Math.round(top.confidence * 100)}% säkerhet): ${top.match_reason}`,
      linkBasis,
    })

    if (outcome.ok) {
      result.autoLinked++
      consumedVouchers.add(top.journal_entry_id)
      result.links.push({
        supplier_invoice_id: plan.invoice.id,
        supplier_invoice_number: plan.invoice.supplier_invoice_number ?? null,
        journal_entry_id: top.journal_entry_id,
        payment_amount: outcome.result.paymentAmount,
        invoice_status: outcome.result.invoiceStatus,
        confidence: top.confidence,
        match_reason: top.match_reason,
        link_basis: linkBasis,
      })
    } else {
      // The RPC re-validates atomically; a rejection here (race, already-linked,
      // amount drift) means it isn't a clean auto-link: surface it.
      result.ambiguous++
      result.review.push({
        supplier_invoice_id: plan.invoice.id,
        supplier_invoice_number: plan.invoice.supplier_invoice_number ?? null,
        reason: 'voucher_contested',
        candidates: plan.candidates,
      })
      log.warn('auto-link rejected by RPC', {
        companyId,
        supplierInvoiceId: plan.invoice.id,
        journalEntryId: top.journal_entry_id,
        code: outcome.code,
      })
    }

    done++
    opts.onProgress?.(done, safePlans.length)
  }

  log.info('reconcile complete', {
    companyId,
    dryRun,
    scanned: result.scanned,
    autoLinked: result.autoLinked,
    ambiguous: result.ambiguous,
    unmatched: result.unmatched,
    capped: result.capped,
  })

  return result
}
