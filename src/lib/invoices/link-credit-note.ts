/**
 * Link an EXISTING credit note to the EXISTING invoice it credits (crm#1852).
 *
 * A kreditfaktura names the invoice it changes (ML 2023:200 17 kap 22-23 §§).
 * One issued here carries that as credited_invoice_id from the start. One
 * that arrived another way (imported at a system change with the reference
 * only in free text) has no link, so the original stays an open, overdue
 * claim in the kundreskontra although the customer owes nothing on it, and
 * no door could say afterwards which invoice it credits: Kreditera creates a
 * second credit note, and a payment would book money that never came.
 *
 * This writes exactly the kundreskontra side of an ordinary credit and
 * nothing else: the credit note points at its original and rests at 'sent'
 * (where a credit note issued here rests), and the original moves to
 * 'credited' through the same write the issue step uses
 * (markOriginalInvoiceCredited). The two then net in the kundreskontra as any
 * credited pair does (reports/credited-pairs.ts).
 *
 * It never books. So it refuses every pair an ordinary credit would have
 * booked a verifikat for (creditNoteNeedsJournalEntry: faktureringsmetoden
 * always, kontantmetoden once the original was paid or booked), a credit
 * note that carries a verifikat of its own, ROT/RUT documents (part of the
 * claim is Skatteverket's) and an original with a kundförlust decision (its
 * reserve is released by a verifikat). Those need the entries first; they
 * are not invented here.
 *
 * It is the user's statement about two documents, so it also refuses what
 * cannot be one credit of one invoice: another customer, another currency or
 * rate, a credit above the invoice's open amount, a credit note already
 * linked, an original already credited. A credit below the open amount (a
 * partial credit) is refused too: the ordinary credit is always a full one,
 * and 'credited' on an invoice the customer still owes part of would take it
 * out of every payment door.
 *
 * One case is already in the books: under kontantmetoden a paid invoice
 * whose credit was refunded, where the refund's verifikat (often imported
 * with the rest of the books at a system change) booked the credit too:
 * Dr 30xx + 26xx / Cr 19xx, the mirror of the payment that booked the sale
 * (BFL 5 kap 2 § third paragraph: the books may wait until payment), or
 * Cr 1686 / 1580 (or an account the company's webshop stores book a payment
 * method to, cardAcquirerReceivableAccounts) when the card acquirer refunded
 * the card, the mirror of a card sale booked on the claim on the acquirer.
 * Naming that verifikat (journalEntryId) links the pair to it instead of refusing:
 * the credit note gets it as its own verifikat and as its refund (one
 * invoice_payments row, dated as the verifikat), so it reads booked and
 * settled exactly as a credit note issued and refunded here, and no issue or
 * repair step books the reversal a second time. Nothing is booked. The
 * verifikat must be posted, not dated ahead of today, in the credit note's
 * räkenskapsår, used by no other document, pay back the whole credit from
 * 19xx or the card claim (refundLeavesFromAccount) without touching
 * kundfordringar, and do nothing but take back a sale (voucherReversesSale).
 *
 * One rule for every door (v1 and the staged MCP tool,
 * lib/operations/invoice-credit-link.ts). A dry run runs every check and
 * stops before the first write.
 */
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { isOwedInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import type { SupabaseClient } from '@supabase/supabase-js'
import { creditNoteNeedsJournalEntry } from '@/lib/bookkeeping/booking-mode'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { documentCurrency } from '@/lib/bookkeeping/ledger-line-amount'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { eventBus } from '@/lib/events'
import {
  AR_CREDIT_SIDE,
  cardAcquirerReceivableAccountsFor,
  invoiceLinePostingAccounts,
  refundLeavesFromAccount,
  voucherReversesSale,
  type SaleCheckLine,
} from '@/lib/invoices/invoice-settlement-side'
import { recordInvoicePaymentRow, removeInvoicePaymentRow } from '@/lib/invoices/invoice-payment-row'
import { markOriginalInvoiceCredited } from '@/lib/invoices/issue-credit-note'
import { paidAtFromDate } from '@/lib/invoices/paid-at'
import { futurePaymentDateRefusal } from '@/lib/invoices/payment-date'
import type { Logger } from '@/lib/logger'
import { ORE_TOLERANCE, roundOre, sumOre } from '@/lib/money'
import type { CreditNote } from '@/types'

/** Where an unlinked credit note may rest: imported as settled, or issued. */
const LINKABLE_CREDIT_NOTE_STATUSES = new Set(['credited', 'sent'])
/**
 * Where a credit note linked to its refund's verifikat may rest. A draft
 * with a number: the provider import makes one of a credit note it shows
 * neither as sent nor as booked, and the verifikat is the proof that it was
 * issued. Not 'credited': the migration's settled credit note, which the
 * provider netted into its original's paid amount, so no money went back on it.
 */
const VOUCHER_LINKABLE_CREDIT_NOTE_STATUSES = new Set(['draft', 'sent'])
/** Statuses that say a payment exists: the booking check names those. */
const PAID_ORIGINAL_STATUSES = new Set(['paid', 'partially_paid'])
/** What a refund's verifikat cannot be: never an affärshändelse of its own. */
const NOT_A_REFUND_SOURCES = new Set(['opening_balance', 'storno'])

type Row = Record<string, unknown>

export type CreditNoteNotLinkableReason = 'not_an_invoice' | 'not_negative' | 'status' | 'refunded'
export type OriginalNotOpenReason = 'same_document' | 'not_an_invoice' | 'is_credit_note' | 'status' | 'has_credit_note'
export type CreditLinkBookingReason =
  | 'accrual_method'
  | 'original_paid_or_booked'
  | 'credit_note_booked'
  | 'rot_rut'
  | 'customer_loss_decision'
export type CreditLinkAmountReason = 'exceeds_open_amount' | 'partial_credit' | 'credit_cap'
export type CreditLinkCurrencyReason = 'currency' | 'exchange_rate'
/**
 * Why the named verifikat cannot be the credit's: not_found, not_posted
 * (cancelled, reversed, a storno or an ingående balans), future_date,
 * other_fiscal_year (the credit note is dated in another räkenskapsår),
 * accrual_method (only kontantmetoden books a credit at its refund),
 * original_not_paid (nothing was paid, so nothing went back: link without a
 * verifikat), foreign_currency, in_use (another document's payment or
 * verifikat), not_a_refund (what left 19xx or the card claim is not the
 * credit amount, or it touches kundfordringar) and no_sale_reversal (it does
 * more than take back a sale: voucherReversesSale).
 */
export type CreditLinkVoucherReason =
  | 'not_found'
  | 'not_posted'
  | 'future_date'
  | 'other_fiscal_year'
  | 'accrual_method'
  | 'original_not_paid'
  | 'foreign_currency'
  | 'in_use'
  | 'not_a_refund'
  | 'no_sale_reversal'

/** The verifikat that booked and refunded the credit. */
export interface CreditRefundVoucher {
  id: string
  entryDate: string
  /** Its reference as the books show it, "C7" (formatVoucher). */
  voucher: string
}

export interface CreditLinkPair {
  creditNote: Row
  original: Row
  /** The credit note's amount, positive. */
  creditAmount: number
  /** What the original still asked for before the link. */
  openAmount: number
  currency: string
  /** The existing verifikat the credit was linked to, or null (the link books nothing and names none). */
  journalEntry: CreditRefundVoucher | null
}

export type LinkCreditNoteResult =
  | ({ ok: true; dryRun: boolean } & CreditLinkPair)
  | { ok: false; code: 'INVOICE_NOT_FOUND'; details: { missing: 'credit_note' | 'invoice' } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE'; details: { reason: CreditNoteNotLinkableReason; status?: string } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_ALREADY_LINKED'; details: { credited_invoice_id: string; same_invoice: boolean } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN'; details: { reason: OriginalNotOpenReason; status?: string } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_CUSTOMER_MISMATCH' }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_CURRENCY_MISMATCH'; details: { reason: CreditLinkCurrencyReason } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_BOOKING_REQUIRED'; details: { reason: CreditLinkBookingReason } }
  | { ok: false; code: 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE'; details: { reason: CreditLinkVoucherReason } }
  | {
      ok: false
      code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH'
      details: { reason: CreditLinkAmountReason; credit_amount: number; open_amount: number }
    }
  /** One of the two documents changed between the read and the write. */
  | { ok: false; code: 'INVOICE_CREDIT_LINK_RACE' }
  | { ok: false; code: 'DB_ERROR'; cause: { message: string; code?: string } }

const amount = (value: unknown): number => roundOre(Number(value) || 0)
const dbFailure = (error: { message: string; code?: string }): LinkCreditNoteResult => ({
  ok: false,
  code: 'DB_ERROR',
  cause: { message: error.message, code: error.code },
})

export async function linkCreditNoteToInvoice(params: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  creditNoteId: string
  invoiceId: string
  log: Logger
  /**
   * The existing verifikat that booked and refunded the credit (kontantmetoden,
   * a paid original). Omitted: the link books nothing and names no verifikat.
   */
  journalEntryId?: string | null
  /** Run every check and stop before the first write. */
  dryRun?: boolean
}): Promise<LinkCreditNoteResult> {
  const { supabase, companyId, userId, creditNoteId, invoiceId, log, dryRun = false } = params
  const journalEntryId = params.journalEntryId ?? null

  const readInvoice = (id: string) =>
    supabase.from('invoices').select('*').eq('id', id).eq('company_id', companyId).maybeSingle()
  const [creditRead, originalRead] = await Promise.all([readInvoice(creditNoteId), readInvoice(invoiceId)])
  if (creditRead.error) return dbFailure(creditRead.error)
  if (originalRead.error) return dbFailure(originalRead.error)
  const creditNote = creditRead.data as Row | null
  const original = originalRead.data as Row | null
  if (!creditNote) return { ok: false, code: 'INVOICE_NOT_FOUND', details: { missing: 'credit_note' } }
  if (!original) return { ok: false, code: 'INVOICE_NOT_FOUND', details: { missing: 'invoice' } }
  if (creditNoteId === invoiceId) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'same_document' } }
  }

  // The credit note: an issued kreditfaktura that credits nothing yet.
  const creditStatus = String(creditNote.status ?? '')
  if ((creditNote.document_type || 'invoice') !== 'invoice') {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE', details: { reason: 'not_an_invoice' } }
  }
  if (creditNote.credited_invoice_id) {
    const linkedTo = String(creditNote.credited_invoice_id)
    return {
      ok: false,
      code: 'INVOICE_CREDIT_LINK_ALREADY_LINKED',
      details: { credited_invoice_id: linkedTo, same_invoice: linkedTo === invoiceId },
    }
  }
  const creditTotal = amount(creditNote.total)
  if (!(creditTotal < 0)) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE', details: { reason: 'not_negative' } }
  }
  const linkableStatuses = journalEntryId ? VOUCHER_LINKABLE_CREDIT_NOTE_STATUSES : LINKABLE_CREDIT_NOTE_STATUSES
  // A draft leaves here issued, so it must carry its number already (ML 17 kap 24 §).
  const unnumberedDraft = creditStatus === 'draft' && !String(creditNote.invoice_number ?? '').trim()
  if (!linkableStatuses.has(creditStatus) || unnumberedDraft) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE', details: { reason: 'status', status: creditStatus } }
  }
  if (amount(creditNote.paid_amount) !== 0) {
    // Money already went back to the customer on it: it is not open credit.
    return { ok: false, code: 'INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE', details: { reason: 'refunded' } }
  }

  // The original: an issued sales invoice, not credited before.
  const originalStatus = String(original.status ?? '')
  if ((original.document_type || 'invoice') !== 'invoice') {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'not_an_invoice' } }
  }
  if (isCreditNoteDocument(original)) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'is_credit_note' } }
  }
  // An issued invoice: still owed (lib/bookkeeping/matchable-statuses.ts) or paid in full.
  if (!isOwedInvoiceStatus(originalStatus) && originalStatus !== 'paid') {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'status', status: originalStatus } }
  }

  if (!creditNote.customer_id || creditNote.customer_id !== original.customer_id) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_CUSTOMER_MISMATCH' }
  }

  // The same currency, and for a foreign one the same rate: only then do the
  // two net in kronor (credited-pairs.ts sameConversion).
  const currency = documentCurrency(creditNote.currency as string | null)
  if (currency !== documentCurrency(original.currency as string | null)) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_CURRENCY_MISMATCH', details: { reason: 'currency' } }
  }
  if (!isKronorCurrency(currency) && (Number(creditNote.exchange_rate) || 0) !== (Number(original.exchange_rate) || 0)) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_CURRENCY_MISMATCH', details: { reason: 'exchange_rate' } }
  }

  // Nothing is booked here, so nothing an ordinary credit would have booked.
  const settingsRead = await supabase
    .from('company_settings')
    .select('accounting_method')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsRead.error) return dbFailure(settingsRead.error)
  const method = checkAccountingMethod(settingsRead)
  const bookingRequired = (reason: CreditLinkBookingReason): LinkCreditNoteResult => ({
    ok: false,
    code: 'INVOICE_CREDIT_LINK_BOOKING_REQUIRED',
    details: { reason },
  })
  const voucherUnsuitable = (reason: CreditLinkVoucherReason): LinkCreditNoteResult => ({
    ok: false,
    code: 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE',
    details: { reason },
  })
  // Only kontantmetoden links without a booking. A method that cannot be
  // read is not taken for it: the link is refused as it is under
  // faktureringsmetoden.
  if (!method.ok || method.accountingMethod === 'accrual') {
    return journalEntryId ? voucherUnsuitable('accrual_method') : bookingRequired('accrual_method')
  }
  const accountingMethod = method.accountingMethod
  // What the original still asks for: the kundreskontra's own reading.
  const originalTotal = amount(original.total)
  const openAmount = roundOre(originalTotal - amount(original.paid_amount))
  if (journalEntryId) {
    // The verifikat pays back what the customer paid: the original is paid in full.
    if (originalStatus !== 'paid' || Math.abs(openAmount) > ORE_TOLERANCE) return voucherUnsuitable('original_not_paid')
    if (!isKronorCurrency(currency)) return voucherUnsuitable('foreign_currency')
  } else if (
    PAID_ORIGINAL_STATUSES.has(originalStatus) ||
    creditNoteNeedsJournalEntry(accountingMethod, {
      journal_entry_id: (original.journal_entry_id as string | null) ?? null,
      status: originalStatus,
      paid_at: (original.paid_at as string | null) ?? null,
      paid_amount: Number(original.paid_amount) || 0,
    })
  ) {
    return bookingRequired('original_paid_or_booked')
  }
  if (creditNote.journal_entry_id) return bookingRequired('credit_note_booked')
  if (amount(creditNote.deduction_total) !== 0 || amount(original.deduction_total) !== 0) {
    return bookingRequired('rot_rut')
  }
  const { data: decisions, error: decisionsError } = await supabase
    .from('invoice_write_offs')
    .select('id')
    .eq('company_id', companyId)
    .eq('invoice_id', invoiceId)
    .limit(1)
  if (decisionsError) return dbFailure(decisionsError)
  if (decisions && decisions.length > 0) return bookingRequired('customer_loss_decision')

  // An original that carries a credit note already has had its balance
  // decided by that one (by the source system for an imported pair): a second
  // link cannot tell what is still open on it.
  const { count: siblingCount, error: siblingsError } = await supabase
    .from('invoices')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('credited_invoice_id', invoiceId)
    .neq('status', 'cancelled')
  if (siblingsError) return dbFailure(siblingsError)
  // An unknown count is not "none".
  if (siblingCount !== 0) {
    return { ok: false, code: 'INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN', details: { reason: 'has_credit_note' } }
  }

  // The credit is a full one: of what the customer still owes, or with a
  // refund's verifikat, of what they paid (the whole invoice).
  const creditAmount = roundOre(-creditTotal)
  const creditTarget = journalEntryId ? originalTotal : openAmount
  const amountMismatch = (reason: CreditLinkAmountReason): LinkCreditNoteResult => ({
    ok: false,
    code: 'INVOICE_CREDIT_LINK_AMOUNT_MISMATCH',
    details: { reason, credit_amount: creditAmount, open_amount: creditTarget },
  })
  if (creditAmount > creditTarget + ORE_TOLERANCE) return amountMismatch('exceeds_open_amount')
  if (creditAmount < creditTarget - ORE_TOLERANCE) return amountMismatch('partial_credit')

  let journalEntry: CreditRefundVoucher | null = null
  if (journalEntryId) {
    const voucher = await readRefundVoucher(
      supabase,
      companyId,
      journalEntryId,
      invoiceId,
      creditAmount,
      String(creditNote.invoice_date ?? ''),
    )
    if (!voucher.ok) return voucher.refusal
    journalEntry = voucher.voucher
  }

  const pair: CreditLinkPair = { creditNote, original, creditAmount, openAmount, currency, journalEntry }
  if (dryRun) return { ok: true, dryRun: true, ...pair }

  // 1. The credit note points at its original and rests where an issued
  // credit note rests; with a refund's verifikat it also carries that as its
  // own and is settled by it, as one issued and refunded here is. Compare-
  // and-set on what was read: a second link, a booking or a status change in
  // between makes this a 0-row update.
  const now = new Date().toISOString()
  // What the undo puts back, taken before the write changes anything.
  const restore: Row = journalEntry
    ? {
        credited_invoice_id: null,
        status: creditStatus,
        journal_entry_id: null,
        paid_amount: creditNote.paid_amount ?? 0,
        paid_at: creditNote.paid_at ?? null,
      }
    : { credited_invoice_id: null, status: creditStatus }
  const linkValues: Row = journalEntry
    ? {
        credited_invoice_id: invoiceId,
        status: 'sent',
        journal_entry_id: journalEntry.id,
        paid_amount: creditTotal,
        paid_at: paidAtFromDate(journalEntry.entryDate),
        updated_at: now,
      }
    : { credited_invoice_id: invoiceId, status: 'sent', updated_at: now }
  const { data: linked, error: linkError } = await supabase
    .from('invoices')
    .update(linkValues)
    .eq('id', creditNoteId)
    .eq('company_id', companyId)
    .is('credited_invoice_id', null)
    .is('journal_entry_id', null)
    .eq('status', creditStatus)
    .select('*')
    .maybeSingle()
  if (linkError) {
    // The schema's own verdict on the pair (enforce_credit_note_total_within_original).
    if (linkError.code === '23514') return amountMismatch('credit_cap')
    return dbFailure(linkError)
  }
  if (!linked) return { ok: false, code: 'INVOICE_CREDIT_LINK_RACE' }

  // Put the credit note back as it was, so nothing half-linked remains.
  const undoLink = async () => {
    const { data: undone, error: undoError } = await supabase
      .from('invoices')
      .update(restore)
      .eq('id', creditNoteId)
      .eq('company_id', companyId)
      .eq('credited_invoice_id', invoiceId)
      .select('id')
    if (undoError || !undone || undone.length === 0) {
      log.error('credit note link could not be undone', undoError ?? undefined, { creditNoteId, invoiceId })
    }
  }

  // 2. The refund's date and verifikat on the credit note, as the refund
  // door records one (refund-credit-note.ts): the kontantmetod cut-off and
  // every reskontra read as of a date read the rows.
  let paymentRowId: string | null = null
  if (journalEntry) {
    const recorded = await recordInvoicePaymentRow(supabase, {
      userId,
      companyId,
      invoice: {
        id: creditNoteId,
        currency: (creditNote.currency as string | null) ?? null,
        exchange_rate: (creditNote.exchange_rate as number | null) ?? null,
        paid_amount: 0,
      },
      paymentDate: journalEntry.entryDate,
      newPaidAmount: creditTotal,
      journalEntryId: journalEntry.id,
      source: 'link',
      linkBasis: { basis: 'user_confirmed' },
    })
    if (!recorded.ok) {
      await undoLink()
      return dbFailure({ message: recorded.error, code: recorded.code })
    }
    paymentRowId = recorded.id
  }

  // 3. The original moves to 'credited', by the write the issue step uses.
  const flipped = await markOriginalInvoiceCredited(supabase, companyId, invoiceId)
  if (!flipped.moved) {
    // The original changed since it was read (paid, credited, cancelled).
    // The link is undone only once the refund row is gone: a row that
    // survives keeps the credit note settled by it, so the two still agree
    // and nothing reads the credit note as unbooked (removeInvoicePaymentRow
    // logs the stranded row for an operator).
    if (await removeInvoicePaymentRow(supabase, companyId, paymentRowId)) await undoLink()
    if (flipped.error) return dbFailure(flipped.error)
    return { ok: false, code: 'INVOICE_CREDIT_LINK_RACE' }
  }

  // The event log's record of who credited the invoice and when, and what
  // the ordinary credit tells its listeners (a payment link on the original
  // is void). The link itself stands whatever a listener does.
  try {
    await eventBus.emit({
      type: 'credit_note.created',
      payload: { creditNote: linked as unknown as CreditNote, companyId, userId },
    })
  } catch (error) {
    log.warn('credit_note.created emit failed after a completed credit note link', error)
  }

  return {
    ok: true,
    dryRun: false,
    creditNote: linked as Row,
    original: { ...original, status: 'credited', remaining_amount: 0 },
    creditAmount,
    openAmount,
    currency,
    journalEntry,
  }
}

type RefundVoucherRead =
  | { ok: true; voucher: CreditRefundVoucher }
  | { ok: false; refusal: LinkCreditNoteResult }

/**
 * The named verifikat, when it booked and refunded this credit: posted and
 * live, used by no other document, its credits on 19xx or the card claim
 * (refundLeavesFromAccount) the whole credit with nothing on kundfordringar,
 * and a debit that takes back a sale.
 */
async function readRefundVoucher(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryId: string,
  originalId: string,
  creditAmount: number,
  creditNoteDate: string,
): Promise<RefundVoucherRead> {
  const unsuitable = (reason: CreditLinkVoucherReason): RefundVoucherRead => ({
    ok: false,
    refusal: { ok: false, code: 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE', details: { reason } },
  })
  const failed = (error: { message: string; code?: string }): RefundVoucherRead => ({ ok: false, refusal: dbFailure(error) })

  const { data: entry, error: entryError } = await supabase
    .from('journal_entries')
    .select('id, status, source_type, entry_date, fiscal_period_id, voucher_series, voucher_number, reversed_by_id')
    .eq('id', journalEntryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (entryError) return failed(entryError)
  if (!entry) return unsuitable('not_found')
  const row = entry as Row
  if (row.status !== 'posted' || row.reversed_by_id || NOT_A_REFUND_SOURCES.has(String(row.source_type ?? ''))) {
    return unsuitable('not_posted')
  }
  const entryDate = String(row.entry_date)
  // A refund is a payment, never dated ahead of today (payment-date.ts).
  if (futurePaymentDateRefusal(entryDate)) return unsuitable('future_date')
  // The credit note and its refund in one räkenskapsår. Under kontantmetoden
  // a credit still owed back on the year's last day is booked there (BFL 5 kap
  // 2 § third paragraph), and the year-end cut-off finds it only while the
  // credit note has no verifikat: linked to a refund of the next year, that
  // skuld would never be booked.
  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('id', String(row.fiscal_period_id ?? ''))
    .eq('company_id', companyId)
    .maybeSingle()
  if (periodError) return failed(periodError)
  const year = period as { period_start: string; period_end: string } | null
  if (!year || creditNoteDate < year.period_start || creditNoteDate > year.period_end) {
    return unsuitable('other_fiscal_year')
  }

  let lines: SaleCheckLine[]
  try {
    lines = await fetchLinesByEntryIds<SaleCheckLine & { id: string }>(
      supabase,
      [journalEntryId],
      'id, account_number, debit_amount, credit_amount',
    )
  } catch (error) {
    return failed({ message: error instanceof Error ? error.message : 'journal_entry_lines read failed' })
  }
  // The claim on a card acquirer: 1686, 1580 and the accounts the company's
  // webshop stores book a payment method to, read only when a line is on an
  // account they could name.
  let cardClaims: readonly string[]
  try {
    cardClaims = await cardAcquirerReceivableAccountsFor(supabase, companyId, lines)
  } catch (error) {
    return failed({ message: error instanceof Error ? error.message : 'webshop_store_settings read failed' })
  }
  const touchesReceivable = lines.some((line) => !!line.account_number?.startsWith(AR_CREDIT_SIDE.accountPrefix))
  // What left the liquid funds or the card claim, net: a debit there on the
  // same verifikat is not refunded.
  const refunded = sumOre(
    lines
      .filter((line) => refundLeavesFromAccount(line.account_number, cardClaims))
      .map((line) => (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)),
  )
  if (touchesReceivable || Math.abs(refunded - creditAmount) > ORE_TOLERANCE) return unsuitable('not_a_refund')
  // Asked without the original's line accounts first: they can only turn a no into a yes.
  if (!voucherReversesSale(lines, [], cardClaims)) {
    let lineAccounts: string[]
    try {
      lineAccounts = await invoiceLinePostingAccounts(supabase, originalId)
    } catch (error) {
      return failed({ message: error instanceof Error ? error.message : 'invoice_items read failed' })
    }
    if (!voucherReversesSale(lines, lineAccounts, cardClaims)) return unsuitable('no_sale_reversal')
  }

  // Used by no other document: a payment of an invoice or a supplier
  // invoice, or an invoice's own verifikat.
  const uses = await Promise.all([
    supabase.from('invoice_payments').select('id').eq('company_id', companyId).eq('journal_entry_id', journalEntryId).limit(1),
    supabase.from('supplier_invoice_payments').select('id').eq('company_id', companyId).eq('journal_entry_id', journalEntryId).limit(1),
    supabase.from('invoices').select('id').eq('company_id', companyId).eq('journal_entry_id', journalEntryId).limit(1),
  ])
  for (const use of uses) {
    if (use.error) return failed(use.error)
    if (use.data && use.data.length > 0) return unsuitable('in_use')
  }

  return {
    ok: true,
    voucher: {
      id: journalEntryId,
      entryDate,
      voucher: formatVoucher({
        voucher_series: (row.voucher_series as string | null) ?? null,
        voucher_number: (row.voucher_number as number | null) ?? null,
      }),
    },
  }
}
