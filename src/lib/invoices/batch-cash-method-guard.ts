import type { SupabaseClient } from '@supabase/supabase-js'
import { ID_READ_CHUNK } from '@/lib/reconciliation/limits'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { chunk } from '@/lib/utils'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { cashPartialPaymentsEnabled } from '@/lib/env/cash-partial-payments-switch'
import { checkPriorCashRecognition, type PriorCashRecognitionRefusal } from '@/lib/bookkeeping/invoice-entries'
import { buildInvoiceCashLines, buildInvoiceCashPartialLines, type InvoiceCashPartialRefusal } from '@/lib/bookkeeping/invoice-lines'
import { oreRoundingLine, oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { ORE_ROUNDING_SETTLEMENT_MAX, equalOre, isZeroOre, roundOre, sumOre } from '@/lib/money'
import type { CreateJournalEntryLineInput, EntityType, Invoice } from '@/types'

// One unbooked supplier invoice paid by the whole row: the single bank match (PH 243).
export { settleSingleSupplierPayment, type SupplierAllocation } from '@/lib/invoices/batch-cash-single-supplier'

/**
 * Kontantmetoden guard for the samlingsbetalning / batch allocation
 * (match_batch_allocate RPC).
 *
 * The RPC settles every allocation as a pure clearing entry: customer
 * invoices are credited to 1510, supplier invoices debited to 2440. That is
 * correct only when the invoice already sits on the ledger (booked at issue
 * or registration). Under kontantmetoden nothing is booked at issue: revenue
 * + utgående moms (or cost + ingående moms) are recognised at PAYMENT. A
 * batch over such invoices therefore books the bank movement against an
 * empty 1510/2440 and the sale or purchase, with its moms, never reaches the
 * ledger at all.
 *
 * The per-invoice paths book these through the generated cash entries
 * (createInvoiceCashEntry / the supplier cash entry). Customer invoices in
 * SEK paid in full are booked by the batch too (crm#1539): each one's part
 * of the samlingsverifikat is that same generated entry without its bank
 * leg (planBatchCashLines below, the RPC's p_cash_lines), so the RPC grows
 * no second kontantmetoden booking implementation. An installment of such an
 * invoice books its share the same way while CASH_PARTIAL_PAYMENTS_ENABLED is
 * set. What those entries cannot carry (supplier invoices, a mix with booked
 * invoices, a foreign currency) still refuses and routes to the per-invoice
 * paths.
 *
 * The test mirrors the single-invoice routes: the invoice's own booking
 * state decides, not only the company setting. An invoice booked at issue
 * before a switch to kontantmetoden still has a receivable/payable to clear,
 * so the batch stays allowed for it.
 */

export interface BatchAllocationRef {
  kind: 'customer_invoice' | 'supplier_invoice'
  invoice_id?: string | null
  supplier_invoice_id?: string | null
}

export interface CashMethodUnbookedInvoice {
  kind: 'customer_invoice' | 'supplier_invoice'
  id: string
  invoice_number: string | null
}

export type CashMethodBatchCheck =
  | { ok: true; unbooked: CashMethodUnbookedInvoice[] }
  | { ok: false; error: unknown }

export async function findCashMethodUnbookedAllocations(
  supabase: SupabaseClient,
  companyId: string,
  allocations: readonly BatchAllocationRef[],
): Promise<CashMethodBatchCheck> {
  // Fail closed (accounted#58): a failed read or a missing row refuses the
  // batch instead of reading as faktureringsmetoden.
  const method = checkAccountingMethod(
    await supabase
      .from('company_settings')
      .select('accounting_method')
      .eq('company_id', companyId)
      .maybeSingle(),
  )
  if (!method.ok) return { ok: false, error: method.error }
  if (method.accountingMethod !== 'cash') return { ok: true, unbooked: [] }

  const customerIds = Array.from(
    new Set(
      allocations.flatMap((a) =>
        a.kind === 'customer_invoice' && a.invoice_id ? [a.invoice_id] : [],
      ),
    ),
  )
  const supplierIds = Array.from(
    new Set(
      allocations.flatMap((a) =>
        a.kind === 'supplier_invoice' && a.supplier_invoice_id ? [a.supplier_invoice_id] : [],
      ),
    ),
  )

  const unbooked: CashMethodUnbookedInvoice[] = []

  // Read in slices: a full batch of ids in one `.in()` overruns the gateway's
  // URL limit (lib/reconciliation/limits.ts).
  for (const part of chunk(customerIds, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, invoice_number, external_invoice_number, journal_entry_id')
      .in('id', part)
      .eq('company_id', companyId)
    if (error) return { ok: false, error }
    for (const row of (data ?? []) as {
      id: string
      invoice_number: string | null
      external_invoice_number: string | null
      journal_entry_id: string | null
    }[]) {
      if (!row.journal_entry_id) {
        unbooked.push({ kind: 'customer_invoice', id: row.id, invoice_number: invoiceNumberOf(row) })
      }
    }
  }

  for (const part of chunk(supplierIds, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, registration_journal_entry_id')
      .in('id', part)
      .eq('company_id', companyId)
    if (error) return { ok: false, error }
    for (const row of (data ?? []) as {
      id: string
      supplier_invoice_number: string | null
      registration_journal_entry_id: string | null
    }[]) {
      if (!row.registration_journal_entry_id) {
        unbooked.push({
          kind: 'supplier_invoice',
          id: row.id,
          invoice_number: row.supplier_invoice_number,
        })
      }
    }
  }

  return { ok: true, unbooked }
}

/**
 * Kontantmetoden in a samlingsbetalning (crm#1539): one bank row that pays
 * several customer invoices which have no verifikat yet.
 *
 * Under kontantmetoden the sale is booked at payment, so there is no 1510 for
 * match_batch_allocate to clear. Each invoice's part of the samlingsverifikat
 * is instead exactly what the single-invoice cash match books
 * (buildInvoiceCashLines, the one builder for that entry): försäljning and
 * utgående moms per rate, the customer's share only on a ROT/RUT invoice
 * (bokslutsmetoden's first step, Skatteverket's share waits for its payout),
 * and a sub-krona gap to what arrived on 3740. Its bank leg is left off: the
 * RPC books one bank leg for the whole row. What is left credits, net, the
 * allocation's amount, which the RPC checks per invoice (p_cash_lines,
 * migration 20261031100700).
 *
 * Planned only for what that entry can carry: every allocation a customer
 * invoice with no verifikat (never a mix with booked invoices: the verifikat
 * takes one source type), SEK on a SEK row (öresavrundning is a whole-krona
 * rule; a foreign invoice settles with a kursdiff the batch cannot see
 * here), nothing paid before and the allocation within a krona of what is
 * owed (the whole-payment entry). Anything else keeps the refusal, with the
 * reason.
 *
 * An installment, a row that pays part of such an invoice or the rest of one
 * paid in part before, books its share of försäljning and utgående moms by
 * the pro-rata rule of Markera som betald (buildInvoiceCashPartialLines), its
 * bank leg left off in the same way. Only while CASH_PARTIAL_PAYMENTS_ENABLED
 * is set, as there: off, it is refused with partial_payment. The rule's own
 * refusals stand (a ROT/RUT or grön teknik deduction, a foreign currency, a
 * periodisering, rows that are not the total), and so does the check that the
 * ledger holds the earlier installments as the rule books them
 * (checkPriorCashRecognition).
 */

/** One revenue, moms or öresavrundning line, as match_batch_allocate's p_cash_lines takes it. */
export interface BatchCashLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string
  dimensions?: Record<string, string>
}

export type BatchCashUnsupported =
  | 'supplier_invoice'
  | 'mixed_with_booked'
  | 'foreign_currency'
  | 'partial_payment'
  | 'customer_share_mismatch'
  | BatchCashInstallmentRefusal

/** Why an installment does not book here, while the pro-rata rule is on. */
export type BatchCashInstallmentRefusal =
  | InvoiceCashPartialRefusal
  | Exclude<PriorCashRecognitionRefusal, 'prior_payments_unreadable'>
  /** remaining_amount is not the total less paid_amount. */
  | 'remaining_mismatch'

/**
 * What the invoice of a refused installment has that stands in the way, for
 * the person who matched the row. A reason that is not here is the batch's
 * own (a foreign currency is refused paid in full too).
 */
const INSTALLMENT_REFUSALS: Partial<Record<BatchCashUnsupported, { sv: string; en: string }>> = {
  tax_deduction: {
    sv: 'har ROT- eller RUT-avdrag, eller skattereduktion för grön teknik',
    en: 'has a ROT, RUT or green technology deduction',
  },
  accrual: { sv: 'har periodiserade rader', en: 'has rows spread over several periods' },
  lines_do_not_match_total: {
    sv: 'har rader som inte stämmer med totalen',
    en: 'has rows that do not add up to its total',
  },
  remaining_mismatch: {
    sv: 'har ett återstående belopp som inte stämmer med det som är betalt',
    en: 'has a remaining amount that does not match what has been paid',
  },
  prior_payments_untraceable: {
    sv: 'har en tidigare betalning som inte går att följa i bokföringen',
    en: 'has an earlier payment that cannot be traced in the books',
  },
  prior_payments_not_pro_rata: {
    sv: 'har tidigare betalningar vars bokförda intäkt och moms inte stämmer med det som är betalt',
    en: 'has earlier payments whose booked revenue and VAT do not match what has been paid',
  },
}

/** The refusal of an installment while the pro-rata rule is on; null when the reason is the batch's own. */
export function batchCashInstallmentRefusal(
  refusal: { unsupported: BatchCashUnsupported; invoiceId?: string },
  unbooked: readonly CashMethodUnbookedInvoice[],
): { code: string; messageSv?: string; messageEn?: string; details: Record<string, unknown> } | null {
  const details = {
    unsupported: refusal.unsupported,
    ...(refusal.invoiceId ? { invoice_id: refusal.invoiceId } : {}),
  }
  // A krona or more above what is left of the invoice is no part of it.
  if (refusal.unsupported === 'invalid_amount') return { code: 'BATCH_OVERSHOOT', details }
  const why = INSTALLMENT_REFUSALS[refusal.unsupported]
  if (!why) return null
  const code = 'BATCH_CASH_INSTALLMENT_UNSUPPORTED'
  const entry = getErrorEntry(code)
  const number = unbooked.find((u) => u.id === refusal.invoiceId)?.invoice_number ?? refusal.invoiceId
  return {
    code,
    messageSv: `${entry?.message_sv ?? ''} Faktura ${number} ${why.sv}.`.trim(),
    messageEn: `${entry?.message_en ?? ''} Invoice ${number} ${why.en}.`.trim(),
    details,
  }
}

/** What an installment was planned on, and what must hold for it to book. */
export interface BatchCashInstallment {
  /** The invoice's paid_amount: the RPC books the lines only while it still is (cash_paid_before). */
  paidBefore: number
  /** What the earlier installments must have recognised (checkPriorCashRecognition). */
  recognisedBefore: Record<string, number>
}

export type BatchCashPlan =
  | {
      ok: true
      cashLines: Record<string, BatchCashLine[]>
      /** By invoice id, the allocations that pay one part of their invoice; absent without any. */
      installments?: Record<string, BatchCashInstallment>
    }
  | { ok: false; unsupported: BatchCashUnsupported; invoiceId?: string }
  | { ok: false; error: unknown }

export interface BatchCashAllocation {
  kind: 'customer_invoice' | 'supplier_invoice'
  invoice_id?: string | null
  supplier_invoice_id?: string | null
  amount: number
}

type CashInvoiceRow = Pick<
  Invoice,
  | 'id'
  | 'invoice_number'
  | 'external_invoice_number'
  | 'currency'
  | 'exchange_rate'
  | 'vat_treatment'
  | 'delivery_country'
  | 'subtotal'
  | 'subtotal_sek'
  | 'vat_amount'
  | 'vat_amount_sek'
  | 'total'
  | 'total_sek'
  | 'items'
  | 'default_dimensions'
  | 'deduction_total'
  | 'paid_amount'
  | 'remaining_amount'
>

/** The builder's lines without the bank leg, as p_cash_lines takes them. */
function withoutBankLeg(lines: readonly CreateJournalEntryLineInput[]): BatchCashLine[] {
  return lines
    .filter((line) => line.account_number !== BANK_LEG_MARKER)
    .map((line) => ({
      account_number: line.account_number,
      debit_amount: roundOre(line.debit_amount),
      credit_amount: roundOre(line.credit_amount),
      ...(line.line_description ? { line_description: line.line_description } : {}),
      ...(line.dimensions && Object.keys(line.dimensions).length > 0 ? { dimensions: line.dimensions } : {}),
    }))
}

/**
 * One installment's part of the samlingsverifikat: its share of försäljning
 * and utgående moms. The last one takes what is left of the invoice, and a
 * sub-krona gap to what arrived is öresavrundning on 3740, without moms, as
 * on the whole payment. That row comes last: it follows the rows that name
 * the invoice, which is how a shared verifikat's öre is told to be this
 * invoice's (paymentOre, lib/bookkeeping/ledger-carried-sek.ts).
 */
function buildInstallmentLines(
  invoice: CashInvoiceRow,
  entityType: EntityType,
  payment: { paidBefore: number; remaining: number; amount: number },
):
  | { ok: true; lines: BatchCashLine[]; recognisedBefore: Record<string, number> }
  | { ok: false; reason: BatchCashInstallmentRefusal } {
  const { paidBefore, remaining, amount } = payment
  const oreGap = oreSettlementResidual(remaining, amount)
  const part = buildInvoiceCashPartialLines(
    invoice,
    entityType,
    { priorPaid: paidBefore, amount: oreGap === 0 ? amount : remaining },
    undefined,
    BANK_LEG_MARKER,
  )
  if (!part.ok) return part
  if (!equalOre(sumOre([paidBefore, remaining]), invoice.total)) return { ok: false, reason: 'remaining_mismatch' }
  const lines = oreGap === 0
    ? part.lines
    : [...part.lines, { ...oreRoundingLine(oreGap, 'customer'), dimensions: part.lines[0]!.dimensions }]
  return { ok: true, lines: withoutBankLeg(lines), recognisedBefore: part.recognisedBefore }
}

/**
 * The p_cash_lines of a pure function: what the RPC books for each
 * allocation, from the invoice rows. Exported for the tests and the preview.
 * `installments`: whether a part payment books its share
 * (cashPartialPaymentsEnabled), or is refused.
 */
export function buildBatchCashLines(
  allocations: readonly BatchCashAllocation[],
  invoices: ReadonlyMap<string, CashInvoiceRow>,
  transactionCurrency: string | null,
  entityType: EntityType,
  options: { installments: boolean } = { installments: false },
): Exclude<BatchCashPlan, { ok: false; error: unknown }> {
  const cashLines: Record<string, BatchCashLine[]> = {}
  const installments: Record<string, BatchCashInstallment> = {}
  for (const allocation of allocations) {
    if (allocation.kind !== 'customer_invoice' || !allocation.invoice_id) {
      return { ok: false, unsupported: 'supplier_invoice' }
    }
    const invoiceId = allocation.invoice_id
    const invoice = invoices.get(invoiceId)
    if (!invoice) return { ok: false, unsupported: 'mixed_with_booked', invoiceId }
    if (!isLedgerCurrency(invoice.currency) || !isLedgerCurrency(transactionCurrency)) {
      return { ok: false, unsupported: 'foreign_currency', invoiceId }
    }
    const remaining = roundOre(invoice.remaining_amount ?? invoice.total)
    const amount = roundOre(allocation.amount)
    if (!isZeroOre(invoice.paid_amount ?? 0) || Math.abs(roundOre(remaining - allocation.amount)) >= ORE_ROUNDING_SETTLEMENT_MAX) {
      if (!options.installments) return { ok: false, unsupported: 'partial_payment', invoiceId }
      const paidBefore = roundOre(invoice.paid_amount ?? 0)
      const part = buildInstallmentLines(invoice, entityType, { paidBefore, remaining, amount })
      if (!part.ok) return { ok: false, unsupported: part.reason, invoiceId }
      cashLines[invoiceId] = part.lines
      installments[invoiceId] = { paidBefore, recognisedBefore: part.recognisedBefore }
      continue
    }

    const { lines } = buildInvoiceCashLines(invoice, entityType, undefined, BANK_LEG_MARKER, amount, undefined, {
      deferDeductionShare: true,
    })
    const bankLeg = lines.filter((line) => line.account_number === BANK_LEG_MARKER)
    // The builder takes what arrived on its bank leg when the customer share
    // (from the items) is within a krona of it; when the share it derives
    // disagrees with the stored remaining_amount it books the share, and the
    // invoice cannot settle on this row.
    if (bankLeg.length !== 1 || !equalOre(bankLeg[0]!.debit_amount, amount) || bankLeg[0]!.credit_amount !== 0) {
      return { ok: false, unsupported: 'customer_share_mismatch', invoiceId }
    }
    cashLines[invoiceId] = withoutBankLeg(lines)
  }
  return { ok: true, cashLines, ...(Object.keys(installments).length > 0 ? { installments } : {}) }
}

/**
 * A placeholder account for the bank leg the builder adds and this plan
 * drops (the RPC books the real one on the row's settlement account). Not a
 * BAS account, so it can never be mistaken for a revenue or moms line.
 */
const BANK_LEG_MARKER = 'BANK'

/**
 * Plan the cash lines for a batch the kontantmetoden guard flagged
 * (findCashMethodUnbookedAllocations): reads the invoices with their items
 * and the company's entity type, then buildBatchCashLines. The rest of an
 * invoice paid in part before books only when the ledger holds the earlier
 * installments.
 */
export async function planBatchCashLines(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
  allocations: readonly BatchCashAllocation[],
  unbooked: readonly CashMethodUnbookedInvoice[],
): Promise<BatchCashPlan> {
  if (unbooked.some((u) => u.kind === 'supplier_invoice')) return { ok: false, unsupported: 'supplier_invoice' }
  const unbookedIds = new Set(unbooked.map((u) => u.id))
  const booked = allocations.find((a) => a.kind !== 'customer_invoice' || !a.invoice_id || !unbookedIds.has(a.invoice_id))
  if (booked) {
    return booked.kind === 'customer_invoice'
      ? { ok: false, unsupported: 'mixed_with_booked', invoiceId: booked.invoice_id ?? undefined }
      : { ok: false, unsupported: 'supplier_invoice' }
  }

  const { data: txRow, error: txError } = await supabase
    .from('transactions')
    .select('currency')
    .eq('id', transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (txError) return { ok: false, error: txError }
  // A missing row is the RPC's refusal (BATCH_TX_NOT_FOUND): plan nothing.
  if (!txRow) return { ok: true, cashLines: {} }

  const invoices = new Map<string, CashInvoiceRow>()
  for (const part of chunk([...unbookedIds], ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('invoices')
      .select(
        'id, invoice_number, external_invoice_number, currency, exchange_rate, vat_treatment, delivery_country, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, default_dimensions, deduction_total, paid_amount, remaining_amount, items:invoice_items(*)',
      )
      .in('id', part)
      .eq('company_id', companyId)
    if (error) return { ok: false, error }
    for (const row of (data ?? []) as CashInvoiceRow[]) invoices.set(row.id, row)
  }

  let entityType: EntityType
  try {
    entityType = await resolveCompanyEntityType(supabase, companyId)
  } catch (error) {
    return { ok: false, error }
  }
  const plan = buildBatchCashLines(allocations, invoices, (txRow as { currency: string | null }).currency, entityType, {
    installments: cashPartialPaymentsEnabled(),
  })
  if (!plan.ok) return plan
  for (const [invoiceId, { paidBefore, recognisedBefore }] of Object.entries(plan.installments ?? {})) {
    if (isZeroOre(paidBefore)) continue
    const prior = await checkPriorCashRecognition(supabase, companyId, invoiceId, paidBefore, recognisedBefore)
    if (prior.ok) continue
    if (prior.reason === 'prior_payments_unreadable') {
      return { ok: false, error: new Error(`The earlier installments of invoice ${invoiceId} could not be read`) }
    }
    return { ok: false, unsupported: prior.reason, invoiceId }
  }
  return plan
}
