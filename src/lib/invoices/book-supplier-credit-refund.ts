/**
 * Book one bank credit as the refund of one kontantmetod supplier credit note
 * that waits for it (creditWaitsForRefund): the one-step form of booking the
 * refund by hand and linking the verifikat to the credit note.
 *
 * Under kontantmetoden the refund is the affärshändelse, so the verifikat
 * takes the purchase back from the credit note's own rows (the cash builder
 * every payment of a purchase uses, on an invoice below zero): Debit 19xx,
 * Credit the cost accounts and 2641. The ledger side is the voucher link
 * (link_supplier_invoice_to_voucher, side bank_debit), which refuses a
 * verifikat that takes no purchase back. Only the whole of what is left is
 * booked here; a part of it stays with the hand booking and the link.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { buildSupplierInvoiceCashLines } from '@/lib/bookkeeping/supplier-invoice-entries'
import { buildSupplierDescription, supplierInvoiceReference } from '@/lib/bookkeeping/supplier-invoice-description'
import { bankBookingContext, booksBankLineInBankDirection } from '@/lib/bookkeeping/bank-booking-context'
import { fetchChartVatTreatments } from '@/lib/bookkeeping/chart-vat-treatments'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { fiscalPeriodForBooking, type FiscalPeriodLookup } from '@/lib/bookkeeping/booking-period'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { postingPort } from '@/lib/posting/port'
import { supplierInvoicePaymentBusinessEvent } from '@/lib/bookkeeping/supplier-invoice-business-events'
import { supplierRowsRefusal } from '@/lib/bookkeeping/booking-mode'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { cancelOrphanedPaymentEntry } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import { creditWaitsForRefund } from '@/lib/invoices/supplier-credit-setoff/plan'
import { cutoffCovers, latestPayableCutoffEnd } from '@/lib/invoices/supplier-link-guards'
import { linkSupplierInvoiceToVoucher } from '@/lib/invoices/supplier-voucher-matching'
import { supplierInvoiceLinePostingAccounts, voucherRefundShare } from '@/lib/invoices/supplier-settlement-side'
import { detectDuplicatePaymentVoucher } from '@/lib/invoices/duplicate-payment-detection'
import { logMatchEvent } from '@/lib/invoices/match-log'
import { decideBankRowRebooking, bankRowRefusalCode } from '@/lib/transactions/is-booked'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { linkBasisColumns, linkBasisColumnsFor } from '@/lib/links/stamp'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, SupplierInvoice } from '@/types'
import type { SupplierBankMatchTransactionRow } from '@/lib/invoices/book-supplier-bank-match'

export type SupplierCreditRefundRefusal = {
  ok: false
  code: string
  details?: Record<string, unknown>
  error?: unknown
}

export interface SupplierCreditRefundPlan {
  ok: true
  fiscalPeriodId: string
  paymentAccount: string
  description: string
  lines: CreateJournalEntryLineInput[]
}

interface RefundArgs {
  transaction: SupplierBankMatchTransactionRow
  /** With `supplier` and `items` embedded. */
  invoice: SupplierInvoice
  companyId: string
  log: Logger
}

/** What the refund would book, or why it cannot: the preview and the booking read the same. */
export async function planSupplierCreditRefund(
  supabase: SupabaseClient,
  { transaction, invoice, companyId, log, findPeriod = fiscalPeriodForBooking }: RefundArgs & {
    /** fiscalPeriodForPreview when nothing is booked: it opens no year. */
    findPeriod?: FiscalPeriodLookup
  },
): Promise<SupplierCreditRefundPlan | SupplierCreditRefundRefusal> {
  const method = checkAccountingMethod(
    await supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).single(),
  )
  if (!method.ok) return { ok: false, code: method.code, details: method.details }
  if (!(transaction.amount > 0) || !creditWaitsForRefund(invoice, method.accountingMethod)) {
    return { ok: false, code: 'MATCH_SI_NOT_EXPENSE', details: { amount: transaction.amount } }
  }
  const left = roundOre(-Number(invoice.remaining_amount))
  if (
    !isLedgerCurrency(transaction.currency) ||
    !isLedgerCurrency(invoice.currency) ||
    roundOre(transaction.amount) !== left ||
    Number(invoice.paid_amount ?? 0) !== 0
  ) {
    return { ok: false, code: 'MATCH_SI_REFUND_AMOUNT', details: { refunded: transaction.amount, left, currency: invoice.currency } }
  }
  const items = invoice.items ?? []
  const noRows = supplierRowsRefusal({ verifikat: 'cash_payment', useCashEntry: true, ownLines: false, items })
  if (noRows) return { ok: false, ...noRows }

  const cutoffEnd = await latestPayableCutoffEnd(supabase, companyId)
  if (cutoffCovers(cutoffEnd, transaction.date, invoice.invoice_date)) {
    return { ok: false, code: 'LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED' }
  }
  const fiscalPeriodId = await findPeriod(supabase, companyId, transaction.date)
  // The preview answers '' for a year the booking would open.
  if (fiscalPeriodId === null) {
    return { ok: false, code: 'INVOICE_PAID_NO_FISCAL_PERIOD', details: { paymentDate: transaction.date } }
  }
  const paymentAccount = await resolveSettlementAccount(supabase, companyId, transaction.cash_account_id, log, transaction.currency)

  const description = buildSupplierDescription(
    'Återbetalning leverantörskreditfaktura',
    supplierInvoiceReference(invoice.supplier_invoice_number, invoice.arrival_number),
    invoice.supplier?.name || undefined,
  )
  const built = buildSupplierInvoiceCashLines(invoice, items, invoice.supplier?.supplier_type ?? 'swedish_business', {
    supplierName: invoice.supplier?.name || undefined,
    paymentAccount,
    ...(invoice.reverse_charge ? { chartVatTreatments: await fetchChartVatTreatments(supabase, companyId) } : {}),
  })
  return {
    ok: true,
    fiscalPeriodId,
    paymentAccount,
    description,
    lines: built.lines.map((line) => ({ ...line, line_description: description })),
  }
}

export type BookSupplierCreditRefundResult =
  | { ok: true; journalEntryId: string; paidAmount: number; remainingAmount: number; invoiceStatus: 'paid' | 'partially_paid' }
  | SupplierCreditRefundRefusal

export async function bookSupplierCreditRefund(
  supabase: SupabaseClient,
  args: RefundArgs & {
    userId: string
    /** The person's edited rows instead of the generated ones. */
    customLines?: CreateJournalEntryLineInput[] | null
    /** "Skapa ny verifikation ändå", bound to the verifikat the duplicate guard named. */
    force?: boolean
    expectedJournalEntryId?: string | null
  },
): Promise<BookSupplierCreditRefundResult> {
  const { transaction, invoice, userId, companyId, log, customLines } = args

  const rebooking = await decideBankRowRebooking(supabase, companyId, transaction, { replace: false })
  if (rebooking.outcome === 'refuse') {
    return {
      ok: false,
      code: bankRowRefusalCode(rebooking, 'MATCH_SI_TX_ALREADY_BOOKED'),
      details: { journal_entry_id: rebooking.journalEntryId, voucher: rebooking.voucher, via: rebooking.via, storno_allowed: false },
    }
  }

  const plan = await planSupplierCreditRefund(supabase, args)
  if (!plan.ok) return plan

  // A refund already booked by hand is linked, not booked again.
  const candidate = await detectDuplicatePaymentVoucher(supabase, {
    companyId,
    transactionId: transaction.id,
    transactionDate: transaction.date,
    transactionAmount: transaction.amount,
    transactionCurrency: transaction.currency ?? null,
    transactionAmountSek: transaction.amount_sek ?? null,
    transactionExchangeRate: transaction.exchange_rate ?? null,
    cashAccountId: transaction.cash_account_id ?? null,
  }, { skipClaimed: true })
  if (candidate && !(args.force && candidate.journal_entry_id === args.expectedJournalEntryId)) {
    return { ok: false, code: 'MATCH_SI_POSSIBLE_DUPLICATE', details: { candidate } }
  }

  const lines = customLines ?? plan.lines
  const { balanced, totalDebit, totalCredit } = lineBalance(lines)
  if (!balanced) return { ok: false, code: 'INVOICE_PAID_LINES_UNBALANCED', details: { totalDebit, totalCredit } }
  if (!booksBankLineInBankDirection(lines, plan.paymentAccount, transaction.amount)) {
    return { ok: false, code: 'BANK_BOOKING_SETTLEMENT_CHANGED', details: { settlement_account: plan.paymentAccount, required_side: 'debit' } }
  }

  // The whole row is marked booked, so edited rows must take in all of it.
  const bankOre = lines
    .filter((line) => line.account_number === plan.paymentAccount)
    .reduce((sum, line) => sum + Math.round((line.debit_amount || 0) * 100) - Math.round((line.credit_amount || 0) * 100), 0)
  // The link counts the debits, so the bank account takes no credit line beside them.
  const creditsBank = lines.some((line) => line.account_number === plan.paymentAccount && (line.credit_amount || 0) > 0)
  if (creditsBank || bankOre !== Math.round(transaction.amount * 100)) {
    return { ok: false, code: 'BANK_BOOKING_SETTLEMENT_CHANGED', details: { settlement_account: plan.paymentAccount, required_side: 'debit' } }
  }

  // Edited rows must still take the purchase back, or nothing can settle the
  // credit note; refused before anything is posted.
  if (customLines) {
    const share = voucherRefundShare(lines, await supplierInvoiceLinePostingAccounts(supabase, invoice.id))
    if (share <= 0) return { ok: false, code: 'LINK_SI_VOUCHER_NO_BANK_DEBIT' }
    // The whole row is marked booked, so all of it must be the refund.
    if (bankOre - Math.round(bankOre * share) > 1) return { ok: false, code: 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_VOUCHER' }
  }

  let journalEntryId: string
  try {
    const input: CreateJournalEntryInput = {
      fiscal_period_id: plan.fiscalPeriodId,
      entry_date: transaction.date,
      description: plan.description,
      source_type: 'supplier_invoice_cash_payment',
      source_id: invoice.id,
      bank_booking_context: [bankBookingContext(transaction, plan.paymentAccount)],
      lines,
    }
    const entry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      event: () => {
        const paid = supplierInvoicePaymentBusinessEvent(
          invoice,
          input,
          { paymentAccount: plan.paymentAccount, generated: !customLines, bankLine: true },
          { linkBasis: linkBasisColumnsFor({ basis: 'user_confirmed' }), settledAmount: transaction.amount },
        )
        // The supplier's money comes in here.
        return { ...paid, evidence: { ...paid.evidence, direction: 'in' as const } }
      },
      input,
    })
    if (!entry) return { ok: false, code: 'MATCH_SI_JE_FAILED' }
    journalEntryId = entry.id
  } catch (err) {
    log.error('supplier credit refund: verifikat not posted', err as Error)
    const code = isBookkeepingError(err) ? (err as { code?: unknown }).code : null
    return { ok: false, code: typeof code === 'string' ? code : 'MATCH_SI_JE_FAILED', error: err }
  }

  const cancel = (explanation: string) =>
    cancelOrphanedPaymentEntry(supabase, companyId, userId, journalEntryId, explanation)
  // A voucher that could not be cancelled is named, so it is linked or reversed.
  const stillPosted: SupplierCreditRefundRefusal = {
    ok: false,
    code: 'VOUCHER_POSTED_NOT_LINKED',
    details: { journal_entry_id: journalEntryId, invoice_id: invoice.id },
  }
  const release = () =>
    supabase
      .from('transactions')
      .update({
        supplier_invoice_id: null,
        journal_entry_id: null,
        potential_supplier_invoice_id: transaction.potential_supplier_invoice_id ?? null,
        is_business: transaction.is_business ?? null,
        reconciliation_method: transaction.reconciliation_method ?? null,
        link_basis: null,
        link_evidence: null,
      })
      .eq('id', transaction.id)
      .eq('company_id', companyId)
      .eq('journal_entry_id', journalEntryId)

  // Claim the row before the link, so nothing else books it meanwhile.
  const { data: claimed, error: claimError } = await supabase
    .from('transactions')
    .update({
      supplier_invoice_id: invoice.id,
      potential_supplier_invoice_id: null,
      journal_entry_id: journalEntryId,
      is_business: true,
      reconciliation_method: null,
      ...linkBasisColumnsFor({ basis: 'user_confirmed' }),
    })
    .eq('id', transaction.id)
    .eq('company_id', companyId)
    .is('supplier_invoice_id', null)
    .is('journal_entry_id', null)
    .select('id')
  if (claimError || !claimed?.length) {
    if (!(await cancel('Automatiskt makulerad: dubblettbokning förhindrad av samtidighetsskydd'))) return stillPosted
    return claimError
      ? { ok: false, code: 'MATCH_SI_LINK_TX_FAILED', error: claimError }
      : { ok: false, code: 'MATCH_SI_TX_ALREADY_BOOKED', details: { via: 'concurrent', storno_allowed: false } }
  }

  const linked = await linkSupplierInvoiceToVoucher(supabase, userId, companyId, {
    supplierInvoiceId: invoice.id,
    journalEntryId,
  })
  if (!linked.ok) {
    const { error: releaseError } = await release()
    if (releaseError) log.error('supplier credit refund: bank row not released', releaseError, { journalEntryId })
    if (!(await cancel('Automatiskt makulerad: kreditfakturan kunde inte kvittas mot verifikatet'))) return stillPosted
    return { ok: false, code: linked.code, details: linked.details }
  }

  // The payment row names the bank row it was made from, as a matched payment does.
  const { error: paymentRowError } = await supabase
    .from('supplier_invoice_payments')
    .update({ transaction_id: transaction.id, ...linkBasisColumns('user_confirmed') })
    .eq('id', linked.result.paymentId)
    .eq('company_id', companyId)
  if (paymentRowError) log.warn('supplier credit refund: payment row not linked to the bank row', paymentRowError)

  await logMatchEvent(supabase, userId, transaction.id, 'matched', {
    supplierInvoiceId: invoice.id,
    newState: { journal_entry_id: journalEntryId, refund: true },
  })

  return {
    ok: true,
    journalEntryId,
    paidAmount: linked.result.paidAmount,
    remainingAmount: linked.result.remainingAmount,
    invoiceStatus: linked.result.invoiceStatus,
  }
}
