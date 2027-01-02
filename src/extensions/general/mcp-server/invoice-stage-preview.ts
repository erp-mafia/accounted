/**
 * What the customer-invoice staging tools show before approval.
 *
 * The approval card and the agent read only the staged title and preview, so
 * both must describe what the commit executor will actually do, worked out
 * from the same inputs it uses (lib/pending-operations/commit.ts):
 *
 *   - mark paid: kontantmetoden books an invoice that has no verifikat yet as
 *     one cash entry; every other case clears the receivable, after the sale
 *     of a deferring company's unbooked invoice is booked first by the Bokför
 *     step (lib/invoices/sale-first.ts, planned by the tool). The lines come
 *     from the builders the executor books with (buildInvoiceCashLines,
 *     buildInvoicePaymentLines), and the description is read off those lines,
 *     so it cannot claim an account the entry does not touch.
 *   - mark sent / send: a draft has no number until approval
 *     (ensureInvoiceNumber), and it is booked at issue under
 *     faktureringsmetoden without deferred booking, and under kontantmetoden
 *     when it is an EU sale (issueBooksDocument).
 *     The number it will most likely get is peeked, never reserved.
 *   - mark sent, paid at issue (crm#1281, the kontantfaktura): refused by the
 *     rule issueAndBookInvoice applies (paidAtIssueBlockReason), else one cash
 *     verifikat on the invoice date, the buildInvoiceCashLines lines the
 *     payment at issue books, in either accounting method.
 *   - mark sent / send, whether it can be issued at all (stagedIssueVerdict):
 *     payment details, a VAT number, a name or an address that is missing is
 *     refused by the issuable the approval asks; a förenklad faktura without
 *     a name or an address (crm#2080) is staged with a note.
 *   - mark paid, the series: the payment names the
 *     verifikationsserie the engine gives its source type
 *     (stagedVoucherSeries over the company's per-type setting),
 *     so the approver sees it before the verifikat is posted.
 *   - send by email, the addresses it goes to (the customer's, and the
 *     company's and the customer's fixed CC copies): a domain DNS says takes
 *     no mail (lib/email/recipient-domain.ts) is staged with a note, never
 *     refused. A blind copy is never named: every member reads the proposal.
 *   - send, the emails the document already got (priorEmailSends): their
 *     count and the latest day, with a note, never a refusal.
 */
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { SupabaseClient } from '@supabase/supabase-js'
import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import {
  buildInvoiceCashLines,
  buildInvoicePaymentLines,
  paymentOreRoundingOf,
  statedOreRoundingOf,
} from '@/lib/bookkeeping/invoice-entries'
import { stagedVoucherSeries } from '@/lib/bookkeeping/entry-preview'
import type { StatedOreRounding } from '@/lib/bookkeeping/invoice-lines'
import { hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { carriedSekOf } from '@/lib/bookkeeping/ledger-carried-sek'
import { resolveInvoicePaymentSourceType } from '@/lib/bookkeeping/propose-payment-lines'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { dbError } from '@/lib/errors/db-error'
import { RECIPIENT_DOMAIN_NO_MAIL, noMailDomains, noMailSentence } from '@/lib/email/no-mail-domains'
import { recipientDomainOf } from '@/lib/email/recipient-domain'
import { fixedInvoiceEmailRecipients, recipientsShownTo, type InvoiceEmailCopies } from '@/lib/invoices/email-recipients'
import { noMailInBatch } from '@/lib/invoices/no-mail-batch'
import { issuable, type IssueRefusal } from '@/lib/invoices/issuable'
import { creditNoteDoorRefusal } from '@/lib/invoices/issue-and-book-invoice'
import { resolveInvoiceSettlementAccount, snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import {
  invoicePartiesVerdict,
  simplifiedInvoiceWarning,
  type InvoicePartiesCustomer,
  type InvoicePartiesVerdict,
} from '@/lib/invoices/invoice-parties'
import { isPaidAsPrinted } from '@/lib/invoices/paid-as-printed'
import { paidAtIssueBlockReason, type PaidAtIssueBlockReason } from '@/lib/invoices/paid-at-issue'
import { withPaymentOre } from '@/lib/invoices/paid-by-customer'
import { priorEmailSends, type PriorEmailSendRow } from '@/lib/invoices/prior-email-sends'
import { registrationIssueRefusal } from '@/lib/invoices/registration-issue'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { formatAmount } from '@/lib/utils'
import type {
  CompanySettings,
  CreateJournalEntryLineInput,
  Invoice,
  InvoiceItem,
  VatTreatment,
} from '@/types'
import { stagedTitle, type StagedTitle } from '@/lib/pending-operations/staged-title'

const log = createLogger('mcp-invoice-stage-preview')

/** The invoice row as fetchInvoiceWithCustomer returns it (`*, customer`). */
export interface StagedInvoiceRow {
  id: string
  invoice_number: string | null
  invoice_date?: string | null
  status?: string | null
  document_type?: string | null
  credited_invoice_id?: string | null
  is_self_billed?: boolean | null
  ore_rounding?: boolean | null
  external_invoice_number?: string | null
  journal_entry_id?: string | null
  payment_cash_account_id?: string | null
  total: number
  total_sek?: number | null
  subtotal: number
  subtotal_sek?: number | null
  vat_amount: number
  vat_amount_sek?: number | null
  currency: string | null
  exchange_rate?: number | null
  vat_treatment: VatTreatment
  delivery_country?: string | null
  default_dimensions?: Record<string, string> | null
  deduction_total?: number | null
  deduction_reclaimed_total?: number | null
  paid_amount?: number | null
  remaining_amount?: number | null
  customer?: { name?: string | null } | null
}

export interface PaymentPreviewLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string
}

export interface MarkPaidPreview {
  /** The method this payment books under: 'cash' only for a never-booked invoice. */
  accounting_method: 'cash' | 'accrual'
  source_type: 'invoice_cash_payment' | 'invoice_paid'
  /** null when the lines could not be built (the commit then refuses on its own terms). */
  journal_entry_preview: {
    lines: PaymentPreviewLine[]
    total_debit: number
    total_credit: number
    /** The verifikationsserie the payment is numbered in; absent when the settings could not be read. */
    voucher_series?: string
  } | null
  /** The 19xx account the payment books on; null when it could not be resolved for the preview. */
  payment_account: string | null
  /** The verifikationsserie the payment is numbered in (stagedVoucherSeries); null when unknown. */
  voucher_series: string | null
  /**
   * Whether the lines round an invoice with öre to whole kronor (3740):
   * staged, so that the approval books what they show. Absent when there are
   * no öre, or no lines.
   */
  ore_rounding?: boolean
  /** The next.description for the staged operation. */
  next_description: string
}

/** The lines a staged payment shows, rounded to öre, with their sums. */
function entryPreviewOf(lines: CreateJournalEntryLineInput[]): NonNullable<MarkPaidPreview['journal_entry_preview']> {
  const previewLines = lines.map((line) => ({
    account_number: line.account_number,
    debit_amount: roundOre(Number(line.debit_amount) || 0),
    credit_amount: roundOre(Number(line.credit_amount) || 0),
    line_description: line.line_description ?? '',
  }))
  return {
    lines: previewLines,
    total_debit: roundOre(previewLines.reduce((sum, l) => sum + l.debit_amount, 0)),
    total_credit: roundOre(previewLines.reduce((sum, l) => sum + l.credit_amount, 0)),
  }
}

/** "debit 1930 / credit 3001, 2611": the accounts an entry touches, read off its lines. */
function describeAccounts(lines: PaymentPreviewLine[]): string {
  const side = (pick: (l: PaymentPreviewLine) => number) =>
    [...new Set(lines.filter((l) => pick(l) > 0).map((l) => l.account_number))].join(', ')
  return `debit ${side((l) => l.debit_amount)} / credit ${side((l) => l.credit_amount)}`
}

/**
 * The journal entry gnubok_mark_invoice_as_paid will post, and the sentence
 * that describes it. Route rule identical to commitMarkInvoicePaid: a
 * kontantmetod company books the cash entry only for an invoice with no
 * verifikat of its own; one booked at issue (also under a since-changed
 * method) clears 1510. The lines come from the executor's own builders,
 * called as it calls them (no bank row, the invoice's settlement account).
 */
export async function buildMarkPaidPreview(
  supabase: SupabaseClient,
  companyId: string,
  invoice: StagedInvoiceRow,
  /**
   * Set when the approval books the invoice's sale first (defer_invoice_booking):
   * the 1510 that sale leaves, off its dry run. No voucher holds it yet.
   */
  options: {
    saleFirstReceivableSek?: number
    /** The account the caller named and the tool validated (payment_account); else resolved here. */
    settlementAccount?: string
  } = {},
): Promise<MarkPaidPreview> {
  // Same read and defaults as loadBookingContext in the commit executor. A
  // failed read stops the staging: "accrual" by default would show the
  // approver an entry the executor does not post.
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('accounting_method, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw dbError(settingsError)
  const companyMethod = (settings as { accounting_method?: string | null } | null)?.accounting_method
  const sourceType = resolveInvoicePaymentSourceType({
    invoiceAlreadyBooked: !!invoice.journal_entry_id,
    accountingMethod: companyMethod === 'cash' ? 'cash' : 'accrual',
  })
  const useCash = sourceType === 'invoice_cash_payment'
  const accountingMethod: 'cash' | 'accrual' = useCash ? 'cash' : 'accrual'
  // settleInvoicePayment names no series: the engine picks it per source type.
  const voucherSeries = await stagedVoucherSeries(supabase, companyId, sourceType)

  let journalEntryPreview: MarkPaidPreview['journal_entry_preview'] = null
  let paymentAccount: string | null = options.settlementAccount ?? null
  let oreRounding: StatedOreRounding | undefined
  try {
    const settlementAccount = options.settlementAccount ?? (await resolveInvoiceSettlementAccount(supabase, companyId, invoice))
    paymentAccount = settlementAccount
    const customerName = invoice.customer?.name ?? undefined
    const paysStatedAmount = () => isPaidAsPrinted(companyId, invoice.id)
    let lines: CreateJournalEntryLineInput[]
    if (useCash) {
      const entityType = await resolveCompanyEntityType(
        supabase,
        companyId,
        (settings as { entity_type?: unknown } | null)?.entity_type,
      )
      // The cash entry books revenue per item (rate, account override, tag),
      // so it needs the rows the executor reads.
      const { data: rows, error } = await supabase
        .from('invoice_items')
        .select('*')
        .eq('invoice_id', invoice.id)
        .order('sort_order', { ascending: true })
      if (error) throw dbError(error, null)
      const withItems = { ...invoice, items: (rows ?? []) as InvoiceItem[] } as unknown as Invoice
      oreRounding = await statedOreRoundingOf(supabase, companyId, withItems, undefined, paysStatedAmount)
      lines = buildInvoiceCashLines(
        withItems, entityType, customerName, settlementAccount, undefined, undefined,
        { deferDeductionShare: companyMethod === 'cash', oreRounding },
      ).lines
    } else {
      const carried_sek = options.saleFirstReceivableSek ?? (await carriedSekOf(supabase, companyId, 'customer', invoice))
      const cleared = { ...(await withPaymentOre(supabase, companyId, invoice as unknown as Invoice)), carried_sek }
      oreRounding = await paymentOreRoundingOf(supabase, companyId, cleared, undefined, paysStatedAmount)
      lines = buildInvoicePaymentLines(cleared, customerName, settlementAccount, undefined, undefined, oreRounding).lines
    }
    journalEntryPreview = { ...entryPreviewOf(lines), ...(voucherSeries ? { voucher_series: voucherSeries } : {}) }
  } catch (err) {
    // A preview is advisory: the executor builds the same entry and refuses
    // with its own error (a foreign invoice without a rate, say).
    log.warn('mark-paid journal entry preview unavailable', {
      invoiceId: invoice.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const how = useCash
    ? 'under kontantmetoden: the invoice has no verifikat of its own, so revenue is recognised at payment'
    : options.saleFirstReceivableSek !== undefined
      ? 'against the receivable its sale verifikat books first (preview.sale_entry: the Bokför step, dated on the invoice date)'
      : 'against the receivable booked when the invoice was issued'
  const series = voucherSeries ? `, as a verifikat in series ${voucherSeries}` : ''
  const next_description = journalEntryPreview
    ? `Once approved, the payment is booked ${how}${series}: ${describeAccounts(journalEntryPreview.lines)}. ` +
      'preview.journal_entry_preview lists the amounts. Use gnubok_get_ar_ledger to confirm the invoice is settled.'
    : `Once approved, the payment is booked ${how}${series}. The lines could not be previewed; the approval builds and ` +
      'checks them. Use gnubok_get_ar_ledger to confirm the invoice is settled.'

  return {
    accounting_method: accountingMethod,
    source_type: sourceType,
    journal_entry_preview: journalEntryPreview,
    payment_account: paymentAccount,
    voucher_series: voucherSeries,
    ...(journalEntryPreview && hasOreToRound(invoice) ? { ore_rounding: oreRounding !== undefined } : {}),
    next_description,
  }
}

export interface PaidAtIssuePreview {
  /** Why the draft cannot be issued paid (paidAtIssueBlockReason), null when it can. */
  block_reason: PaidAtIssueBlockReason | null
  /** null when refused, or when the lines could not be built (the approval then refuses on its own terms). */
  journal_entry_preview: MarkPaidPreview['journal_entry_preview']
  /** As MarkPaidPreview's: the approval issues and books it as the lines show. */
  ore_rounding?: boolean
  /** The next.description for the staged operation. */
  next_description: string
}

/**
 * What gnubok_mark_invoice_as_sent with paid_at_issue_account (crm#1281, the
 * kontantfaktura) will do on approval. The refusal is paidAtIssueBlockReason
 * over the draft's items, the rule issueAndBookInvoice applies at commit; the
 * lines are buildInvoiceCashLines to the chosen account, what the payment at
 * issue books (settleInvoicePayment with recognizeSaleAtPayment), whatever
 * the company's accounting method.
 */
export async function buildPaidAtIssuePreview(
  supabase: SupabaseClient,
  companyId: string,
  invoice: StagedInvoiceRow,
  accountNumber: string,
): Promise<PaidAtIssuePreview> {
  const { data: rows, error } = await supabase
    .from('invoice_items')
    .select('*')
    .eq('invoice_id', invoice.id)
    .order('sort_order', { ascending: true })
  if (error) throw dbError(error)
  const items = (rows ?? []) as InvoiceItem[]

  const blockReason = paidAtIssueBlockReason({ ...invoice, items })
  if (blockReason) return { block_reason: blockReason, journal_entry_preview: null, next_description: '' }

  let journalEntryPreview: PaidAtIssuePreview['journal_entry_preview'] = null
  let oreRounding: StatedOreRounding | undefined
  try {
    // A failed read leaves the preview out (the catch below) rather than
    // previewing the accrual entry for a kontantmetoden company.
    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('entity_type, accounting_method')
      .eq('company_id', companyId)
      .maybeSingle()
    if (settingsError) throw dbError(settingsError)
    const entityType = await resolveCompanyEntityType(
      supabase,
      companyId,
      (settings as { entity_type?: unknown } | null)?.entity_type,
    )
    const withItems = { ...invoice, items } as unknown as Invoice
    // Kontantmetoden books a ROT/RUT invoice in two steps (settleInvoicePayment
    // passes the same flag); faktureringsmetoden reports the whole moms now.
    const cashMethod = (settings as { accounting_method?: string | null } | null)?.accounting_method === 'cash'
    oreRounding = await statedOreRoundingOf(supabase, companyId, withItems)
    journalEntryPreview = entryPreviewOf(
      buildInvoiceCashLines(
        withItems, entityType, invoice.customer?.name ?? undefined, accountNumber, undefined, undefined,
        { deferDeductionShare: cashMethod, oreRounding },
      ).lines,
    )
  } catch (err) {
    // Advisory, as for mark paid: the approval builds the same entry and
    // refuses with its own error (a foreign invoice without a rate, say).
    log.warn('paid-at-issue journal entry preview unavailable', {
      invoiceId: invoice.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const accounts = journalEntryPreview ? `: ${describeAccounts(journalEntryPreview.lines)}` : ''
  return {
    block_reason: null,
    journal_entry_preview: journalEntryPreview,
    ...(journalEntryPreview && hasOreToRound(invoice) ? { ore_rounding: oreRounding !== undefined } : {}),
    next_description:
      `Once approved, the invoice is numbered and issued already paid: one verifikat on the invoice date${accounts}, ` +
      'no receivable on 1510, and its status is paid. Use gnubok_get_ar_ledger to confirm nothing is left open.',
  }
}

/** "Kund AB, 4 321,50 SEK": the draft as the user recognises it before it has a number. */
export function describeUnnumberedInvoice(invoice: StagedInvoiceRow, customerName: string): string {
  const amount = `${formatAmount(Number(invoice.total) || 0)} ${invoice.currency ?? 'SEK'}`
  return customerName ? `${customerName}, ${amount}` : amount
}

/** What a send delivers to the customer. */
export type SentDocumentKind = 'invoice' | 'credit_note' | 'proforma' | 'quote'

/**
 * The document a send delivers, so the approval names it: a quote, a
 * proforma or a credit note is not "the invoice" (the dialog's sentence,
 * components/pending-operations/vocabulary.ts).
 */
export function sentDocumentKind(
  invoice: Pick<StagedInvoiceRow, 'document_type' | 'credited_invoice_id' | 'total'>,
): SentDocumentKind {
  if (invoice.document_type === 'quote') return 'quote'
  if (invoice.document_type === 'proforma') return 'proforma'
  return isCreditNoteDocument(invoice) ? 'credit_note' : 'invoice'
}

export interface IssuePreview {
  /** Whether approving posts the invoice's own verifikat now (issueBooksDocument: faktureringsmetoden not deferred, or a kontantmetod EU sale). */
  will_post_journal_entry: boolean
  /** The number the draft will most likely get. Peeked, not reserved; null when unknown. */
  expected_invoice_number: string | null
  expected_invoice_number_note?: string
}

/**
 * What issuing a draft will do: post a verifikat or not (the same predicate
 * markInvoiceSentAndBook applies), and the number ensureInvoiceNumber will
 * most likely assign. Never throws: a failed read leaves the field unknown.
 */
export async function buildIssuePreview(
  supabase: SupabaseClient,
  companyId: string,
  invoice: StagedInvoiceRow,
): Promise<IssuePreview> {
  const isDraft = (invoice.status ?? 'draft') === 'draft'
  const isRealInvoice = !invoice.document_type || invoice.document_type === 'invoice'

  let willPost = false
  if (isDraft && isRealInvoice && !isCreditNoteDocument(invoice) && !invoice.journal_entry_id) {
    const { data: settings, error } = await supabase
      .from('company_settings')
      .select('accounting_method, defer_invoice_booking')
      .eq('company_id', companyId)
      .maybeSingle()
    // No settings row books at issue (the historical default); a failed read
    // claims nothing it cannot back.
    willPost = error ? false : issueBooksDocument(invoice, settings as Parameters<typeof issueBooksDocument>[1])
  }

  if (invoice.invoice_number) {
    return { will_post_journal_entry: willPost, expected_invoice_number: invoice.invoice_number }
  }
  // Self-billing invoices keep the counterparty's number and never take one
  // from our series (ensureInvoiceNumber).
  if (invoice.is_self_billed) {
    return { will_post_journal_entry: willPost, expected_invoice_number: invoice.external_invoice_number ?? null }
  }
  // Delivery notes have their own sequence, which the peek does not cover.
  if (invoice.document_type === 'delivery_note' || !isDraft) {
    return { will_post_journal_entry: willPost, expected_invoice_number: null }
  }

  const { data: peeked, error: peekError } = await supabase.rpc('peek_next_invoice_number', {
    p_company_id: companyId,
    p_document_type: invoice.document_type ?? 'invoice',
  })
  if (peekError || typeof peeked !== 'string' || !peeked) {
    if (peekError) log.warn('peek_next_invoice_number failed', { error: peekError.message })
    return { will_post_journal_entry: willPost, expected_invoice_number: null }
  }
  return {
    will_post_journal_entry: willPost,
    expected_invoice_number: peeked,
    expected_invoice_number_note:
      'Expected, not reserved: the number is assigned at approval and moves on if another invoice is issued first.',
  }
}

/** What the approval's issue step will say of a staged draft. */
export interface StagedIssueVerdict {
  /** Why the approval refuses to issue it, or null. */
  refusal: IssueRefusal | null
  /** The parties' verdict, for the note of a förenklad faktura (simplifiedInvoiceNote). */
  parties: InvoicePartiesVerdict
}

/**
 * Whether the approval can issue this draft, asked before a person is: the
 * payee as the issue step freezes it (read here, never written), then the same
 * issuable over the draft with its lines and the company's settings, and the
 * VAT registration abroad it is made under. So a company without payment
 * details or a VAT number, or a missing name or address (crm#2080), is said
 * while the invoice is staged. A failed read of the settings or the lines
 * claims nothing: the approval decides.
 */
export async function stagedIssueVerdict(
  supabase: SupabaseClient,
  companyId: string,
  row: StagedInvoiceRow,
): Promise<StagedIssueVerdict> {
  if ((row.status ?? 'draft') !== 'draft') return { refusal: null, parties: 'ok' }
  const invoice = row as unknown as Invoice & { customer?: InvoicePartiesCustomer | null }
  // A credit note has its own issue step, which these tools do not run.
  if (isCreditNoteDocument(invoice)) return { refusal: creditNoteDoorRefusal(invoice), parties: 'ok' }

  const { data: company, error } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error || !company) return { refusal: null, parties: 'ok' }
  const settings = company as CompanySettings
  const { data: rows, error: itemsError } = await supabase
    .from('invoice_items')
    .select('deduction_type, vat_rate, line_type, vat_account')
    .eq('invoice_id', row.id)
  if (itemsError) return { refusal: null, parties: 'ok' }

  const payee = await snapshotInvoicePayee(supabase, companyId, invoice, { persist: false })
  if (!payee.ok) return { refusal: { code: payee.code, details: payee.details }, parties: 'ok' }
  const draft = { ...invoice, payment_details: payee.payee, items: (rows ?? []) as InvoiceItem[] }
  // The approval reads the rate a draft lacks, so none now is no refusal then.
  const refused = issuable(draft, settings)
  return {
    refusal:
      (refused?.code === 'INVOICE_SEND_RATE_MISSING' ? null : refused)
      ?? (await registrationIssueRefusal(supabase, companyId, invoice)),
    parties: invoicePartiesVerdict(draft, draft.customer, settings),
  }
}

/**
 * The staged note for a förenklad faktura without the seller's or the
 * buyer's name or address, in the agent's language, or null.
 */
export function simplifiedInvoiceNote(verdict: InvoicePartiesVerdict): string | null {
  const warning = simplifiedInvoiceWarning(verdict)
  if (!warning) return null
  const fix = verdict === 'buyer_missing_simplified'
    ? 'Before approval, gnubok_update_customer adds it.'
    : 'The user fills them in under Inställningar > Företagsuppgifter; you cannot.'
  return `${warning.code}: ${warning.message_en} ${fix}`
}

/** The addresses an invoice email is sent to, as the send's own fields name them. */
export interface StagedEmailCustomer {
  email: string | null
  invoice_email_cc_addresses?: string[] | null
  invoice_email_bcc_addresses?: string[] | null
}

const RECIPIENT_DOMAIN_FIX =
  "Check with the user before approval: gnubok_update_customer corrects the customer's address and copies; the company's fixed copies are set under Inställningar > Utskick."

/**
 * Who the approval emails the customer's invoice to, the fixed CC copies
 * included. Never a blind copy: the note is kept with the proposal, which every
 * member reads, so it holds what recipientsShownTo shows a person of no role.
 */
async function stagedRecipients(
  supabase: SupabaseClient,
  companyId: string,
): Promise<(customer: StagedEmailCustomer) => string[]> {
  // The company's fixed copies; a failed read leaves them out of the check.
  // read-error-ignored: an advisory note for the approver, never a refusal; the send reads the copies itself
  const { data: settings } = await supabase
    .from('company_settings')
    .select('invoice_email_cc_addresses, invoice_email_bcc_addresses')
    .eq('company_id', companyId)
    .maybeSingle()
  return (customer) => recipientsShownTo(null, fixedInvoiceEmailRecipients(settings as InvoiceEmailCopies | null, customer))
}

/**
 * The staged note when an address the invoice email goes to (stagedRecipients)
 * is on a domain that receives no mail by DNS (no MX and no address, NXDOMAIN
 * or the null MX), or null: every such domain does, or DNS did not answer
 * clearly (lib/email/no-mail-domains.ts). A warning for the approver, never a refusal.
 */
export async function recipientDomainNote(
  supabase: SupabaseClient,
  companyId: string,
  customer: StagedEmailCustomer,
): Promise<string | null> {
  const recipients = await stagedRecipients(supabase, companyId)
  const found = await noMailDomains(recipients(customer))
  return found.length > 0 ? `${RECIPIENT_DOMAIN_NO_MAIL}: ${noMailSentence(found, 'invoice')} ${RECIPIENT_DOMAIN_FIX}` : null
}

/**
 * recipientDomainNote for a batch: names each draft by its customer and amount,
 * and a domain all of them go to once.
 */
export async function bulkRecipientDomainNote(
  supabase: SupabaseClient,
  companyId: string,
  invoices: ReadonlyArray<{ id: string; total: number; currency: string; customer: StagedEmailCustomer & { name: string } }>,
): Promise<string | null> {
  const recipients = await stagedRecipients(supabase, companyId)
  const emails = invoices.map(({ id, total, currency, customer }) => ({
    id,
    name: `${customer.name} ${total} ${currency}`,
    domains: [...new Set(recipients(customer).map(recipientDomainOf).filter((domain): domain is string => domain !== null))],
  }))
  const { all, some } = noMailInBatch(emails, new Set(await noMailDomains(emails.flatMap(({ domains }) => domains))))
  if (all.length === 0 && some.length === 0) return null
  const said = [
    some.length > 0 &&
      `these invoices go to a domain that receives no email (DNS has no mail server for it), so they would not arrive there: ${some
        .map(({ name, domains }) => `${name} (${domains.join(', ')})`)
        .join('; ')}.`,
    all.length > 0 && `every invoice in the batch also goes to ${all.join(', ')}, which receives no email.`,
  ]
  return `${RECIPIENT_DOMAIN_NO_MAIL}: ${said.filter(Boolean).join(' ')} ${RECIPIENT_DOMAIN_FIX}`
}

/**
 * What a send's staging says about the emails the document already got
 * (priorEmailSends): the count and the day of the latest in the preview, so
 * the approver sees them under their own labels, and a note for the agent.
 * Null when it was never emailed. An email with no clear answer from the mail
 * provider may have arrived, so it is named too. A warning, never a refusal: a history
 * that cannot be read is logged and leaves the preview as it was.
 */
export async function priorEmailSendsStaging(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoiceId: string,
): Promise<{ preview: { prior_email_sends?: number; last_emailed_on?: string | null; unconfirmed_email_sends?: number }; note: string } | null> {
  const { data, error } = await supabase.rpc('list_invoice_delivery_summaries_for_service', {
    p_company_id: companyId,
    p_user_id: userId,
    p_invoice_id: invoiceId,
  })
  if (error) {
    log.warn('prior email sends: delivery history not readable', { invoiceId, reason: error.message })
    return null
  }
  const sends = priorEmailSends((data ?? []) as PriorEmailSendRow[])
  const unconfirmed =
    sends.unconfirmed > 0
      ? {
          preview: { unconfirmed_email_sends: sends.unconfirmed },
          note: 'MAY_HAVE_BEEN_EMAILED: the mail provider gave no clear answer to an earlier email of this document, so the customer may already have it. Check with the user before approval that it did not arrive.',
        }
      : null
  if (sends.count === 0) return unconfirmed
  const times = sends.count === 1 ? 'once' : `${sends.count} times`
  const last = sends.lastSentOn ? `, last on ${sends.lastSentOn}` : ''
  return {
    preview: { prior_email_sends: sends.count, last_emailed_on: sends.lastSentOn, ...unconfirmed?.preview },
    note: [
      `ALREADY_EMAILED: this document was already emailed ${times}${last} (gnubok_get_invoice_deliveries lists each send). Approving sends it again: check with the user that the customer needs another copy.`,
      ...(unconfirmed ? [unconfirmed.note] : []),
    ].join(' '),
  }
}

/** " (förväntat nr F-103)" for a title, or "" when the number is unknown or already set. */
export function expectedNumberSuffix(invoice: StagedInvoiceRow, issue: IssuePreview): StagedTitle | '' {
  if (invoice.invoice_number || !issue.expected_invoice_number) return ''
  return stagedTitle('expected_invoice_number')` (förväntat nr ${issue.expected_invoice_number})`
}

/** The lines a staged kreditfaktura refund shows (lib/invoices/refund-credit-note.ts), with their sums. */
export function refundEntryPreview(lines: CreateJournalEntryLineInput[]): NonNullable<MarkPaidPreview['journal_entry_preview']> {
  return entryPreviewOf(lines)
}
