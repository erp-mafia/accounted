import { ORE_TOLERANCE } from '@/lib/money'
import { itemHasAccrual } from './accruals/account-suggestions'
import { supplierInvoiceReverseChargeKind } from './vat-entries'

/**
 * #967 "Registrera men bokför inte": whether issuing an invoice (registering
 * a supplier invoice, sending a customer invoice) books it inline.
 *
 * Inline booking happens only under faktureringsmetoden (accrual) with
 * defer_invoice_booking off. Kontantmetoden companies book at payment (except
 * an EU goods acquisition, supplierInvoiceBookingMoment, and an EU sale,
 * customerInvoiceBookingMoment), and deferred companies book via the explicit
 * "Bokför" routes (POST /api/supplier-invoices/[id]/book,
 * POST /api/invoices/[id]/book) instead.
 *
 * The payment flows route on whether a live journal-entry link exists, but
 * only kontantmetoden books the whole invoice at payment. Under
 * faktureringsmetoden a payment is a clearing (2440 or 1510), so an invoice
 * still unbooked when it is settled is booked first through the Bokför step:
 * a supplier invoice's registration (lib/supplier-invoices/registration-
 * first.ts), a customer invoice's sale (lib/invoices/sale-first.ts).
 */
export function booksInvoicesOnIssue(
  settings:
    | { accounting_method?: string | null; defer_invoice_booking?: boolean | null }
    | null
    | undefined
): boolean {
  // No settings row: match the historical default (accrual, book at issue).
  if (!settings) return true
  return (settings.accounting_method || 'accrual') === 'accrual' && !settings.defer_invoice_booking
}

/**
 * Whether issuing THIS customer document (send or mark sent) posts its own
 * verifikat. Only a faktura books at issue: a proforma, an offert and a
 * följesedel are marked sent without one in every accounting method. One rule
 * for the issue step and the send dialog that describes it beforehand, so the
 * dialog never promises a booking for a quote (crm#1202). A faktura books at
 * the moment customerInvoiceBookingMoment gives it. Credit notes have their
 * own rule (creditNoteNeedsJournalEntry).
 */
export function issueBooksDocument(
  document: { document_type?: string | null; vat_treatment?: string | null },
  settings: Parameters<typeof booksInvoicesOnIssue>[0],
): boolean {
  const isRealInvoice = !document.document_type || document.document_type === 'invoice'
  return isRealInvoice && customerInvoiceBookingMoment(invoiceBookingMoment(settings), document) === 'issue'
}

/**
 * When an invoice's own verifikat is posted, for the surfaces that describe
 * it before the user confirms (review dialogs, ready lines). Derived from
 * booksInvoicesOnIssue so a UI never re-derives it from accounting_method:
 *
 * - 'issue': faktureringsmetoden, posted at registration (or send).
 * - 'payment': kontantmetoden, posted when the invoice is paid, as one cash
 *   entry with no 2440/1510 leg. Wins over the defer flag.
 * - 'manual': defer_invoice_booking, posted by the explicit Bokför step.
 */
export type InvoiceBookingMoment = 'issue' | 'payment' | 'manual'

export function invoiceBookingMoment(
  settings: Parameters<typeof booksInvoicesOnIssue>[0],
): InvoiceBookingMoment {
  if (booksInvoicesOnIssue(settings)) return 'issue'
  return settings?.accounting_method === 'cash' ? 'payment' : 'manual'
}

/**
 * When THIS customer invoice's own verifikat is posted, from the company's
 * moment (invoiceBookingMoment): the same, except that a sale to a business
 * in another EU country (vat_treatment 'reverse_charge': goods on 3108,
 * ruta 35, services on 3308, ruta 39) is booked at issue under kontantmetoden
 * too.
 *
 * Such a sale is reported in the period its invoice is issued, not the period
 * it is paid in. ML 2023:200 7 kap. 29 § reports a leverans of goods to
 * another EU country "för den redovisningsperiod då fakturan har utfärdats",
 * 7 kap. 30 § a service that goes in the periodisk sammanställning for the
 * period of its beskattningsgrundande händelse, and SFL 35 kap. 2 § puts the
 * periodisk sammanställning in the same period. Neither depends on the
 * method: Skatteverket, "Sälja varor till andra EU-länder": "Bestämmelserna
 * gäller oavsett om du har bokslutsmetoden eller faktureringsmetoden som
 * redovisningsmetod". Kontantmetoden (7 kap. 16 §) is a rule for utgående
 * skatt, which these sales do not carry. For a service Skatteverket accepts
 * the invoice date when the invoice follows the supply closely (Handledning
 * för skatteförfarandet, avsnitt 35.2.2), the date faktureringsmetoden books
 * on too.
 *
 * Booked at issue, the sale reaches rutor 35 and 39 and the sammanställning
 * in the invoice's period, and the payment clears 1510: every payment,
 * credit and cut-off door routes on invoices.journal_entry_id, as for an
 * invoice the kontantmetod year-end carry links. BFL 5 kap. 2 § only allows a
 * kontantmetod company to wait for the payment; it never requires it. The
 * mirror of supplierInvoiceBookingMoment.
 */
export function customerInvoiceBookingMoment(
  companyMoment: InvoiceBookingMoment,
  invoice: { vat_treatment?: string | null },
): InvoiceBookingMoment {
  if (companyMoment === 'payment' && invoice.vat_treatment === 'reverse_charge') return 'issue'
  return companyMoment
}

/**
 * When THIS supplier invoice's registration verifikat is posted, from the
 * company's moment (invoiceBookingMoment): the same, except that a
 * unionsinternt förvärv av varor is booked at registration under
 * kontantmetoden too.
 *
 * ML 2023:200 7 kap. 26 and 40 §§ put the output and the input moms of an
 * EU goods acquisition in the period in which the invoice is issued, at the
 * latest the period holding the 15th of the month after the acquisition,
 * whatever method the buyer uses: 7 kap. 16 § lets the buyer report reverse
 * charge at payment only under 16 kap. 6 and 8-16 §§ (services from abroad,
 * domestic reverse charge), not 16 kap. 17 § (the EU goods acquisition). The
 * invoice is booked whole, dated on the invoice date and linked through
 * registration_journal_entry_id, the faktureringsmetod shape the kontantmetod
 * year-end carry already uses: every payment, credit and cut-off door routes
 * on that link, so the payment clears 2440 and nothing is booked twice. BFL
 * 5 kap. 2 § only allows a kontantmetod company to wait for the payment; it
 * never requires it. EU services keep the company's moment.
 */
export function supplierInvoiceBookingMoment(
  companyMoment: InvoiceBookingMoment,
  invoice: { reverse_charge?: boolean | null; reverse_charge_kind?: string | null },
  supplierType: string | null | undefined,
): InvoiceBookingMoment {
  if (companyMoment === 'payment' && isEuGoodsAcquisition(invoice, supplierType)) return 'issue'
  return companyMoment
}

/**
 * The date THIS supplier invoice's registration verifikat is dated: the
 * invoice date, except that an EU goods acquisition is dated no later than
 * the 15th of the month after its delivery.
 *
 * ML 2023:200 7 kap. 26 § reports the output moms of a unionsinternt förvärv
 * av varor for the period in which the invoice is issued, but at the latest
 * for the period holding the 15th day of the month after the month the
 * beskattningsgrundande händelse occurred, which 7 kap. 12 § puts at the
 * acquisition (the delivery); 7 kap. 40 § deducts the input moms in the
 * same period. The registration books both, so an invoice issued after that
 * 15th is dated on it, and an earlier invoice keeps its own date. Without a
 * delivery_date (an optional field) the invoice date is all there is to go
 * by. One rule for every door, under both methods: the registration builder
 * dates the verifikat by it and the doors check the period lock on it.
 *
 * An acquisition reported under a VAT registration in another EU country
 * (registration_purchase eu_acquisition) is dated the same way: the 15th is
 * article 69 of Directive 2006/112/EC, the same in every member state.
 */
export function supplierInvoiceRegistrationDate(
  invoice: {
    invoice_date: string
    delivery_date?: string | null
    reverse_charge?: boolean | null
    reverse_charge_kind?: string | null
    registration_purchase?: string | null
  },
  supplierType: string | null | undefined,
): string {
  const acquisition = invoice.registration_purchase === 'eu_acquisition' || isEuGoodsAcquisition(invoice, supplierType)
  if (!invoice.delivery_date || !acquisition) return invoice.invoice_date
  const latest = fifteenthOfFollowingMonth(invoice.delivery_date)
  return latest !== null && latest < invoice.invoice_date ? latest : invoice.invoice_date
}

/** YYYY-MM-15 of the month after a YYYY-MM-DD date, or null for any other shape. */
function fifteenthOfFollowingMonth(date: string): string | null {
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(date)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) return null
  const nextYear = month === 12 ? year + 1 : year
  const nextMonth = month === 12 ? 1 : month + 1
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-15`
}

/** Whether registering this supplier invoice posts its verifikat now (supplierInvoiceBookingMoment). */
export function supplierInvoiceBooksOnRegistration(
  settings: Parameters<typeof booksInvoicesOnIssue>[0],
  invoice: { reverse_charge?: boolean | null; reverse_charge_kind?: string | null },
  supplierType: string | null | undefined,
): boolean {
  return supplierInvoiceBookingMoment(invoiceBookingMoment(settings), invoice, supplierType) === 'issue'
}

/**
 * A unionsinternt förvärv av varor (ruta 20): the kind the invoice's reverse
 * charge books, by the rule every builder of its lines reads.
 */
function isEuGoodsAcquisition(
  invoice: { reverse_charge?: boolean | null; reverse_charge_kind?: string | null },
  supplierType: string | null | undefined,
): boolean {
  return (
    invoice.reverse_charge === true &&
    supplierType === 'eu_business' &&
    supplierInvoiceReverseChargeKind(supplierType, invoice.reverse_charge_kind) === 'eu_goods'
  )
}

/**
 * Kontantmetoden guard for the GENERATED payment entries on never-booked
 * invoices. createInvoiceCashEntry and createSupplierInvoiceCashEntry always
 * book the FULL invoice (revenue or expense + VAT + a full-total settlement
 * leg); neither takes a payment amount. A generated cash entry is therefore
 * only valid when the payment settles the invoice in full from a fully
 * unpaid state:
 *
 * - a partial payment would book the whole invoice against a smaller bank
 *   movement and declare the whole VAT at once, but bokslutsmetoden reports
 *   moms at payment, so each installment's moms belongs to its own receipt
 *   period;
 * - completing a previously part-paid invoice would book the full total a
 *   second time on the settlement account.
 *
 * Callers reject with INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED (customer) or
 * SI_CASH_PARTIAL_UNSUPPORTED (supplier). The exceptions are the customer
 * settlement service (settleInvoicePayment) and the pooled match
 * (planBatchCashLines) while CASH_PARTIAL_PAYMENTS_ENABLED is set: for the
 * shapes cashProRataUnsupportedReason accepts, they book the payment with the
 * pro-rata builder (buildInvoiceCashPartialLines) instead of refusing. Every
 * other door still refuses, so a non-null result here never means "book the
 * full cash entry". Invoices already booked at issue are
 * never affected: their payment is a plain clearing entry against 1510/2440,
 * which handles partials fine.
 */
export function cashPartialBlockReason(opts: {
  invoiceAlreadyBooked: boolean
  accountingMethod: string
  priorPaidAmount: number | null | undefined
  paysRemainingInFull: boolean
}): 'partial_payment' | 'previously_partially_paid' | null {
  if (opts.invoiceAlreadyBooked) return null
  if ((opts.accountingMethod || 'accrual') !== 'cash') return null
  if (!opts.paysRemainingInFull) return 'partial_payment'
  if (Math.round((opts.priorPaidAmount ?? 0) * 100) !== 0) return 'previously_partially_paid'
  return null
}

/**
 * The one rule for a supplier invoice that has no rows: a verifikat GENERATED
 * from the invoice books the purchase from its rows, so an invoice that holds
 * only a header gives one with no amounts, which the engine refused only at
 * posting (as unbalanced), after the doors had read and planned everything.
 * No cost account or moms is guessed, as the kontantmetod cut-off carries no
 * such invoice either (rowlessSupplierInvoices). Two verifikat are built from
 * the rows, each refused before anything is written:
 *
 *   - `registration`, SI_BOOK_NO_ROWS: the faktureringsmetoden registration
 *     (supplierInvoiceRegistrationLines: a cost line per account, the
 *     ingående moms, and 2440 by their balance). Asked by the Bokför step
 *     (bookSupplierInvoice), so its dry run (the kontering on the invoice)
 *     and every door that books the registration before a payment
 *     (registration-first.ts) refuse with it too.
 *   - `cash_payment`, SI_CASH_NO_ROWS: the kontantmetoden payment of a
 *     never-booked invoice (buildSupplierInvoiceCashLines: a cost line per
 *     account, the ingående moms per rate, the payment account credited with
 *     their sum). Rows the person writes for the payment (`ownLines`) book
 *     what they say and read none of the invoice's rows, so they are not
 *     refused; an invoice booked at registration is a 2440 clearing and never
 *     reaches this (`useCashEntry` false). Asked by the bank match plan
 *     (planSupplierBankMatch) and the mark-paid plan (planSupplierSettlement).
 */
type SupplierRowsItems = ReadonlyArray<unknown> | null | undefined
type SupplierRowsRefusal<Code> = { code: Code; details: { reason: 'no_rows' } } | null

export function supplierRowsRefusal(opts: {
  verifikat: 'registration'
  items: SupplierRowsItems
}): SupplierRowsRefusal<'SI_BOOK_NO_ROWS'>
export function supplierRowsRefusal(opts: {
  verifikat: 'cash_payment'
  useCashEntry: boolean
  ownLines: boolean
  items: SupplierRowsItems
}): SupplierRowsRefusal<'SI_CASH_NO_ROWS'>
export function supplierRowsRefusal(
  opts:
    | { verifikat: 'registration'; items: SupplierRowsItems }
    | { verifikat: 'cash_payment'; useCashEntry: boolean; ownLines: boolean; items: SupplierRowsItems },
): SupplierRowsRefusal<'SI_BOOK_NO_ROWS' | 'SI_CASH_NO_ROWS'> {
  if (opts.verifikat === 'cash_payment' && (!opts.useCashEntry || opts.ownLines)) return null
  if ((opts.items ?? []).length > 0) return null
  return {
    code: opts.verifikat === 'registration' ? 'SI_BOOK_NO_ROWS' : 'SI_CASH_NO_ROWS',
    details: { reason: 'no_rows' },
  }
}

/**
 * Why the pro-rata kontantmetoden builder cannot split a payment of this
 * never-booked customer invoice, or null when it can.
 *
 * - 'foreign_currency': the cash entry converts at the invoice's booking rate
 *   while each installment arrives at its own rate; splitting a foreign
 *   invoice needs a per-installment kursdiff rule the builder does not have.
 * - 'tax_deduction': on a ROT/RUT or grön teknik invoice the customer pays
 *   only their share and Skatteverket pays the deduction later (1513). When
 *   the 1513 leg and its revenue belong to a customer installment is a
 *   question for the accountant, so these stay whole-payment only.
 * - 'accrual': a periodiserad row books on 29xx or 17xx and is dissolved by
 *   the schedule its own verifikat creates; the cash entry books försäljning,
 *   so a share of it would lose the periodisering.
 *
 * The builder itself also refuses an invoice whose revenue and moms lines do
 * not add up to its total, and the doors refuse when the earlier installments
 * in the ledger are not the pro-rata ones (reasons the caller sees in the
 * details of INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED, and of the pooled match's
 * BATCH_CASH_INSTALLMENT_UNSUPPORTED).
 */
export type CashProRataUnsupportedReason = 'foreign_currency' | 'tax_deduction' | 'accrual'

export function cashProRataUnsupportedReason(invoice: {
  currency?: string | null
  deduction_total?: number | null
  items?: ReadonlyArray<{
    deduction_type?: string | null
    accrual_period_start?: string | null
    accrual_period_end?: string | null
  }> | null
}): CashProRataUnsupportedReason | null {
  if ((invoice.currency || 'SEK') !== 'SEK') return 'foreign_currency'
  if (Math.abs(invoice.deduction_total ?? 0) > ORE_TOLERANCE) return 'tax_deduction'
  if ((invoice.items ?? []).some((item) => !!item.deduction_type)) return 'tax_deduction'
  if ((invoice.items ?? []).some((item) => itemHasAccrual(item))) return 'accrual'
  return null
}

/** The booked-ness signals on a customer invoice being credited. */
export interface CustomerCreditNoteOriginal {
  /** Set once the sale reached the ledger, at issue or at payment. */
  journal_entry_id?: string | null
  status?: string | null
  paid_at?: string | null
  paid_amount?: number | null
}

/**
 * Whether a customer credit note must post a reversing verifikat.
 *
 * The test is "did the original reach the ledger", not "which accounting
 * method is configured". Under faktureringsmetoden the sale was booked at
 * issue, so the reversal always applies; a deferred original that is still
 * unbooked is booked first (creditBooksOriginalFirst), so the reversal
 * applies there too. Under kontantmetoden nothing is
 * booked at issue, and skipping the credit note is correct while the invoice
 * is still unpaid: there is no entry to reverse and recognition waits for
 * cash. Once the invoice has been PAID, the payment verifikat already booked
 * the revenue and the utgående moms (26xx, rutorna 10-12). Leaving that
 * un-reversed overstates both for as long as the credit stands, and the
 * original is marked 'credited' with no accounting trace at all, so nothing
 * links a later refund back to it. ML 17 kap: the seller reduces utgående
 * moms in the credit note's period.
 *
 * createCreditNoteJournalEntry's shape works for both cases: the 1510 credit
 * leaves the refund owed to the customer on kundfordringar, which the outgoing
 * refund payment clears, exactly as the supplier side leaves a 2440 debit.
 */
export function creditNoteNeedsJournalEntry(
  accountingMethod: string,
  original: CustomerCreditNoteOriginal | null | undefined,
): boolean {
  if ((accountingMethod || 'accrual') === 'accrual') return true
  return customerOriginalReachedLedger(original)
}

/**
 * Whether the customer invoice's sale is in the ledger: its own verifikat is
 * linked (at issue, by the explicit Bokför step, or a migrated
 * registration), or it was paid with no verifikat of its own. Under
 * kontantmetoden that payment booked the full cash-style entry. A deferring
 * company's payment books the sale first (lib/invoices/sale-first.ts), so
 * its paid invoices carry the link; one paid before that rule (2026-10-17)
 * got only the 1510 clearing, which needs a rättelse, not a second sale here.
 */
function customerOriginalReachedLedger(original: CustomerCreditNoteOriginal | null | undefined): boolean {
  if (!original) return false
  return (
    !!original.journal_entry_id ||
    original.status === 'paid' ||
    !!original.paid_at ||
    Math.round(Math.abs(original.paid_amount ?? 0) * 100) !== 0
  )
}

/**
 * Whether crediting this customer invoice must first book the original's own
 * verifikat (accounted#45).
 *
 * Under faktureringsmetoden with defer_invoice_booking (#967) an invoice is
 * sent without a verifikat and booked later by the explicit Bokför step. The
 * sent invoice and its kreditfaktura are both affärshändelser that must be
 * bokförda (BFL 5 kap 1-2 §§; faktureringsmetoden books at fakturadatum),
 * and the credit verifikat is the mirror of the original's (ML 17 kap
 * 22-23 §§: utgående moms is reduced in the credit's period). Reversing a
 * sale the books never recorded would understate revenue and utgående moms,
 * and afterwards the original could not be booked at all (it is credited).
 * So the credit books the original first through the same Bokför step, then
 * posts its own reversal.
 *
 * Deferred companies only: there a missing link is what "unbooked" means,
 * the way the worklist and the Bokför step read it. A company that books at
 * issue can hold unlinked originals whose sale is in the ledger through
 * migrated or SIE-imported verifikat (fxExposureScope reads them the same
 * way), and booking those again would double the revenue. Kontantmetoden
 * books the sale at payment, never here.
 */
export function creditBooksOriginalFirst(
  settings: Parameters<typeof booksInvoicesOnIssue>[0],
  original: CustomerCreditNoteOriginal | null | undefined,
): boolean {
  if (!original) return false
  if (invoiceBookingMoment(settings) !== 'manual') return false
  return !customerOriginalReachedLedger(original)
}

/** The booked-ness signals on a supplier invoice being credited. */
export interface SupplierCreditNoteOriginal {
  /** Set when the invoice was booked at registration (faktureringsmetoden). */
  registration_journal_entry_id?: string | null
  /** Set when the invoice was booked at payment (kontantmetoden). */
  payment_journal_entry_id?: string | null
  status?: string | null
  paid_at?: string | null
  paid_amount?: number | null
}

/**
 * Whether a supplier credit note must post a reversing verifikat.
 *
 * The mirror of creditNoteNeedsJournalEntry() on the customer side: a credit
 * note reverses whatever actually reached the ledger, so the test is "did the
 * original get booked", not "which accounting method is configured".
 *
 * Under faktureringsmetoden the original was booked at registration, so the
 * reversal always applies; a deferred original that is still unbooked is
 * booked first (supplierCreditBooksOriginalFirst), so the reversal applies
 * there too. Under kontantmetoden nothing is booked at
 * registration, and skipping the credit note is correct while the invoice is
 * still unpaid: there is no entry to reverse and recognition waits for cash.
 * But once the invoice has been PAID, the payment verifikat has already booked
 * the expense and claimed the ingående moms (2641, ruta 48). Leaving that
 * un-reversed overstates both the cost and the VAT deduction for as long as
 * the credit stands, and the invoice is marked 'credited' with no accounting
 * trace at all, so nothing links a later refund back to it.
 *
 * createSupplierCreditNoteEntry's shape works for both cases: the 2440 debit
 * leaves a claim on the supplier that the refund payment clears, exactly as
 * the customer side leaves a 1510 credit for a refund owed to the customer.
 */
export function supplierCreditNoteNeedsJournalEntry(
  accountingMethod: string,
  original: SupplierCreditNoteOriginal | null | undefined,
): boolean {
  if ((accountingMethod || 'accrual') === 'accrual') return true
  return supplierOriginalReachedLedger(original)
}

/**
 * Whether the supplier invoice's cost is in the ledger: its registration
 * verifikat is linked, or a payment reached it. Under kontantmetoden that
 * payment booked the whole invoice; a deferring company's payment books the
 * registration first (lib/supplier-invoices/registration-first.ts), so a
 * paid invoice without the link predates that rule and needs a rättelse, not
 * a second registration here.
 */
function supplierOriginalReachedLedger(original: SupplierCreditNoteOriginal | null | undefined): boolean {
  if (!original) return false
  return (
    !!original.registration_journal_entry_id ||
    !!original.payment_journal_entry_id ||
    original.status === 'paid' ||
    !!original.paid_at ||
    Math.round(Math.abs(original.paid_amount ?? 0) * 100) !== 0
  )
}

/**
 * Whether crediting this supplier invoice must first book its registration
 * verifikat (accounted#58, the supplier twin of accounted#45).
 *
 * Under faktureringsmetoden with defer_invoice_booking (#967) an invoice is
 * registered without a verifikat and booked later by the explicit Bokför
 * step. The invoice and its kreditfaktura are both affärshändelser that must
 * be bokförda (BFL 5 kap 1-2 §§), and the credit reverses the original's
 * kontering, reducing ingående moms in the credit's period (ML 17 kap
 * 22-23 §§). A reversal of a cost the books never recorded would understate
 * the cost and ruta 48, and the original could never be booked afterwards
 * (it is credited). So the credit books the registration first through the
 * Bokför step, then posts its own reversal.
 *
 * A company that books at registration can hold unlinked originals whose cost
 * is in the ledger through migrated or SIE-imported verifikat, and booking
 * those again would double the cost. There it is only the original whose own
 * registration was taken out by a storno (registrationWasReversed), which the
 * caller reads: credited as it is, its purchase would leave the books twice.
 * Kontantmetoden books the invoice at payment, never here.
 */
export function supplierCreditBooksOriginalFirst(
  settings: Parameters<typeof booksInvoicesOnIssue>[0],
  original: SupplierCreditNoteOriginal | null | undefined,
  registrationReversed = false,
): boolean {
  if (!original) return false
  const moment = invoiceBookingMoment(settings)
  if (moment !== 'manual' && !(moment === 'issue' && registrationReversed)) return false
  return !supplierOriginalReachedLedger(original)
}
