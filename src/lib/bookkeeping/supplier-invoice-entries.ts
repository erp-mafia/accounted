import { bankBookingContext } from '@/lib/bookkeeping/bank-booking-context'
import { fiscalPeriodForBooking, type FiscalPeriodLookup } from './booking-period'
import { findFiscalPeriod } from './engine'
import { fxDifferenceLine } from './ore-rounding'
import { buildCurrencyMetadata, isLedgerCurrency } from './currency-utils'
import { buildSupplierDescription, supplierInvoiceReference } from './supplier-invoice-description'
import {
  generateReverseChargePurchaseLines,
  supplierInvoiceReverseChargeKind,
  type ChartVatTreatments,
} from './vat-entries'
import { fetchChartVatTreatments } from './chart-vat-treatments'
import { supplierInvoiceRegistrationDate } from './booking-mode'
import { assertAccruedCostLinesBookable } from './accruals/accrued-cost-guard'
import { generateSlpLines, isSlpPensionAccount } from './slp-lines'
import { coerceDimensionsBag } from './dimension-resolver'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { postingPort } from '@/lib/posting/port'
import {
  supplierCreditNoteBusinessEvent,
  supplierInvoicePaymentBusinessEvent,
  supplierInvoiceRegistrationBusinessEvent,
  type SupplierInvoicePostingContext,
  type SupplierPaymentPostingContext,
} from './supplier-invoice-business-events'
import { creditNatural, debitNatural } from './line-side'
import { supplierInvoiceTotalsTolerance } from '@/lib/bookkeeping/supplier-invoice-line-totals'
import {
  addSupplierBankFeeLine,
  buildSupplierPaymentClearingLines,
  resolveSupplierCashSettlement,
  supplierOreRoundingLine,
} from './supplier-payment-lines'
import {
  foreignRegistrationVat,
  groupExpenseBuckets,
  groupReverseChargeByRate,
  groupVatByRate,
  inputVatLines,
  isForeignRegistrationPurchase,
  isSupplierInvoiceReverseCharge,
  itemsHaveVat,
  reverseChargeNonDeductibleVat,
  slpBaseSek,
  supplierInvoiceRegistrationLines,
  supplierInvoiceRowLines,
  toSekOrThrow,
} from './supplier-invoice-registration-lines'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExpenseClaimLineInput } from '@/lib/expenses/expense-claims-service'
import type {
  CreateJournalEntryInput,
  Transaction,
  CreateJournalEntryLineInput,
  JournalEntry,
  SupplierInvoice,
  SupplierInvoiceItem,
} from '@/types'

// The FX refusal and the SEK conversion moved with the registration builder
// (client-safe, so the review dialog can preview it); their callers import
// them from here.
export {
  SupplierInvoiceFxRateMissingError,
  toSekOrThrow,
} from './supplier-invoice-registration-lines'

const log = createLogger('supplier-invoice-entries')

/**
 * The least that tolerance ever is, in SEK (see
 * supplierRowsPayableToleranceSek). The rows are compared in SEK, where each
 * cost bucket and moms group of a foreign invoice is rounded to the öre on
 * its own. The registration's rule counts in the invoice's currency and knows
 * nothing of that rounding, which outgrows it at a rate below 1 SEK.
 */
const ROWS_PAYABLE_TOLERANCE_FLOOR_SEK = 1

/**
 * How far a verifikat built from an invoice's stored rows may put 244x from
 * the invoice's payable, in SEK, before it is refused (a credit note's
 * reversal, the kontantmetod year-end carry): what the registration itself
 * accepts between a document total and its lines
 * (supplierInvoiceTotalsTolerance: öresavrundning plus per-line moms
 * rounding, capped), at the invoice's rate, and never under the floor. One
 * rule for all: what the registration accepts as rounding, they accept too.
 */
export function supplierRowsPayableToleranceSek(
  invoice: Pick<SupplierInvoice, 'currency' | 'exchange_rate'>,
  lineCount: number,
): number {
  const rate = invoice.currency !== 'SEK' && invoice.exchange_rate != null && invoice.exchange_rate > 0
    ? invoice.exchange_rate
    : 1
  return Math.max(ROWS_PAYABLE_TOLERANCE_FLOOR_SEK, supplierInvoiceTotalsTolerance(lineCount) * rate)
}

/**
 * Raised, before anything is posted, when a credit note built from the
 * original's rows would move 244x by another amount than the original's
 * payable: the rows do not add up to their invoice (duplicated, missing,
 * stored without their sign, or not there at all, as on some migrated
 * invoices). Posting it would leave 2440 off by the difference while the
 * reskontra shows nothing left.
 */
export class SupplierCreditNoteRowsMismatchError extends Error {
  constructor(
    public readonly rowsPayableSek: number,
    public readonly invoicePayableSek: number,
  ) {
    super(
      `The invoice's rows reverse ${rowsPayableSek} SEK on 244x, but the invoice's payable is ${invoicePayableSek} SEK; refusing to post a credit note that does not match it.`
    )
    this.name = 'SupplierCreditNoteRowsMismatchError'
  }
}

/**
 * Create journal entry when a supplier invoice is registered (accrual method)
 *
 * Swedish domestic (25% VAT):
 *   Debit  5xxx/6xxx (per item's account_number)   [item line_total]
 *   Debit  2641 Ingående moms (per rate)            [VAT per rate group]
 *   Credit 2440 Leverantörsskulder                  [total incl VAT]
 *
 * EU/non-EU reverse charge (services):
 *   Debit  5xxx/6xxx (per item)                     [total]
 *   Debit  2645 Beräknad ingående moms (per rate)   [fiktiv VAT per rate]
 *   Credit 26x4 Utgående moms omvänd (per rate)     [fiktiv VAT per rate]
 *   Credit 2440 Leverantörsskulder                  [total]
 *
 * Exempt / export (vat_treatment says the invoice carries no Swedish moms):
 *   Debit  5xxx/6xxx (per item's account_number)    [gross, no 2641 at all]
 *   Credit 2440 Leverantörsskulder                  [same gross]
 *
 * Note: Goods imports via Tullverket (customs) use a different accounting path
 * (2615/2645) and are not handled here: only services use reverse charge.
 *
 * Posting port (step 2d): the verifikat goes through lib/posting, which
 * hands `input` to the engine unchanged and, while POSTING_EVENTS is shadow
 * or strict, records the purchase.registered event first and has the engine
 * link it to the draft before a voucher number is drawn. `posting` is what
 * the door saw (its link basis, the inbox item), called only while the port
 * is on: off, the engine gets the call it always did.
 */
export async function createSupplierInvoiceRegistrationEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  supplierName?: string,
  posting?: () => SupplierInvoicePostingContext,
): Promise<JournalEntry | null> {
  const input = await buildSupplierInvoiceRegistrationEntryInput(
    supabase, companyId, invoice, items, supplierType, supplierName, fiscalPeriodForBooking,
  )
  if (!input) return null
  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => supplierInvoiceRegistrationBusinessEvent(invoice, posting?.()),
    input,
  })
}

/**
 * The registration verifikat createSupplierInvoiceRegistrationEntry would
 * post, without posting it: the fiscal period lookup (and, for a
 * reverse-charge invoice, the company's momskoder; for an upplupen kostnad on
 * 29xx, the lock state of its month-ends) are the only database reads, and
 * nothing is written. The deferred "Bokför" dry run previews these lines.
 * Returns null when no open fiscal period covers the registration date
 * (supplierInvoiceRegistrationDate). Throws the same generator errors (SupplierInvoiceFxRateMissingError,
 * AccruedCostPeriodInvalidError, AccruedCostPeriodLockedError) the
 * committing path throws.
 */
export async function buildSupplierInvoiceRegistrationEntryInput(
  supabase: SupabaseClient,
  companyId: string,
  invoice: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  supplierName?: string,
  // How the date's year is found; the booking and its dry run pass the lookups of booking-period.ts.
  findPeriod: FiscalPeriodLookup = findFiscalPeriod,
): Promise<CreateJournalEntryInput | null> {
  // The invoice date, or for an EU goods acquisition at the latest the 15th
  // of the month after its delivery (ML 7 kap. 26 and 40 §§).
  const entryDate = supplierInvoiceRegistrationDate(invoice, supplierType)
  const fiscalPeriodId = await findPeriod(supabase, companyId, entryDate)
  if (fiscalPeriodId === null) {
    log.warn('No open fiscal period found for registration date:', entryDate)
    return null
  }

  // An upplupen kostnad (29xx line) books its months right after this
  // registration: refuse here, before the 29xx debit exists, when one of
  // those months cannot take its entry (every door reaches this point).
  await assertAccruedCostLinesBookable(supabase, companyId, invoice.invoice_date, items)

  // A self-billing invoice is ours, issued in the supplier's name (crm#1367):
  // the verifikat says so, under the number from our series.
  const desc = buildSupplierDescription(
    invoice.is_self_billed ? 'Självfaktura' : 'Leverantörsfaktura',
    invoice.supplier_invoice_number,
    supplierName,
    `(ankomstnr ${invoice.arrival_number})`,
  )
  // The same pure builder the review dialog previews before the invoice
  // exists (crm#1190): the cost, moms and reverse-charge rows, and 2440 by
  // their balance.
  const lines = supplierInvoiceRegistrationLines(
    invoice, items, supplierType, desc, await chartForRowLines(supabase, companyId, invoice, supplierType),
  )

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: entryDate,
    description: desc,
    source_type: 'supplier_invoice_registered',
    source_id: invoice.id,
    lines,
  }

  return input
}

/**
 * The company's momskoder when the invoice books omvänd skattskyldighet (the
 * only case the row lines read them), else undefined without a read.
 */
async function chartForRowLines(
  supabase: SupabaseClient,
  companyId: string,
  invoice: SupplierInvoice,
  supplierType: string,
): Promise<ChartVatTreatments | undefined> {
  return isSupplierInvoiceReverseCharge(invoice, supplierType)
    ? fetchChartVatTreatments(supabase, companyId)
    : undefined
}

/**
 * Every line the registration books for the invoice's rows, all but the skuld
 * on 2440 (supplierInvoiceRowLines), with the company's momskoder read for a
 * reverse-charge invoice. The kreditfaktura (createSupplierCreditNoteEntry)
 * books these same lines on the other side.
 */
async function buildSupplierInvoiceRowLines(
  supabase: SupabaseClient,
  companyId: string,
  invoice: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  desc: string,
): Promise<CreateJournalEntryLineInput[]> {
  return supplierInvoiceRowLines(
    invoice, items, supplierType, desc, await chartForRowLines(supabase, companyId, invoice, supplierType),
  )
}

export interface SupplierInvoicePaymentLinesOptions {
  /**
   * SEK cleared off 2440: at the booked rate when there is a kursdifferens;
   * with `sekClearingDebt`, the SEK that left the bank for the invoice, net
   * of any fee. Always SEK, never the invoice's currency: the manual doors
   * resolve it with resolveSupplierPaymentSek (#2955).
   */
  paymentAmount: number
  /** Kursvinst (> 0) or kursförlust (< 0) in SEK; omit for none. */
  exchangeRateDifference?: number
  supplierName?: string
  /** Account credited. */
  paymentAccount: string
  /** Bank fee on top of the invoice (splitSupplierBankFee), booked on 6570. */
  bankFeeSek?: number
  /**
   * Pure-SEK bank match: the SEK debt this payment clears off 2440 (the
   * invoice's remaining). There is no kursdifferens in SEK, so
   * exchangeRateDifference must be omitted.
   */
  sekClearingDebt?: number
  /**
   * Foreign invoice settled from a bank row: the units of the invoice's
   * currency this payment clears off 2440, stamped on that line beside its
   * kronor as the registration stamps its credit (crm#1590). Omit when not
   * known; a SEK invoice never takes it.
   */
  apInInvoiceCurrency?: number
}

export interface SupplierInvoicePaymentLines {
  description: string
  /** The payment account the bank leg credits. */
  creditAccount: string
  lines: CreateJournalEntryLineInput[]
  /** The öresavrundning booked on 3740 (SEK clearing only); 0 for none. */
  oreDiffSek: number
}

/**
 * The verifikat of a supplier payment under faktureringsmetoden, pure:
 * createSupplierInvoicePaymentEntry books exactly these lines and the payment
 * previews show them, so the rows a user approves or edits carry what gets
 * booked, the invoice's dimensions on every leg included.
 *
 *   Debit  2440 Leverantörsskulder   [payment amount]
 *   Credit 1930 Företagskonto        [payment amount]
 *
 * With exchange rate difference:
 *   Debit  2440 Leverantörsskulder   [original SEK amount]
 *   Credit 1930 Företagskonto        [actual SEK paid]
 *   Credit/Debit 3960/7960           [difference]
 *
 * SEK clearing of a matched bank row (`sekClearingDebt`): the lines come from
 * buildSupplierPaymentClearingLines, so a sub-krona difference between the
 * debt and the bank amount is booked on 3740 and 2440 clears in full.
 */
export function buildSupplierInvoicePaymentLines(
  invoice: Pick<SupplierInvoice, 'supplier_invoice_number' | 'arrival_number' | 'default_dimensions'> &
    Partial<Pick<SupplierInvoice, 'currency' | 'exchange_rate'>>,
  options: SupplierInvoicePaymentLinesOptions,
): SupplierInvoicePaymentLines {
  const { paymentAmount, exchangeRateDifference, supplierName, bankFeeSek, sekClearingDebt } = options
  if (sekClearingDebt !== undefined && exchangeRateDifference) {
    throw new Error('buildSupplierInvoicePaymentLines: a SEK clearing has no exchange rate difference')
  }
  const creditAccount = options.paymentAccount

  const desc = buildSupplierDescription('Utbetalning leverantörsfaktura', invoice.supplier_invoice_number, supplierName, `(ankomstnr ${invoice.arrival_number})`)
  const lines: CreateJournalEntryLineInput[] = []
  // Dimensions PR7: the payment voucher re-propagates the linked invoice's
  // default bag onto every leg (incl. FX result lines), see the stamp below.
  const defaultDimensions = coerceDimensionsBag(invoice.default_dimensions)
  let oreDiffSek = 0

  if (sekClearingDebt !== undefined) {
    // Matched SEK bank row: 3740 öresavrundning and the 6570 bank fee included.
    const clearing = buildSupplierPaymentClearingLines({
      apSek: sekClearingDebt,
      bankSek: paymentAmount,
      paymentAccount: creditAccount,
      bankFeeSek,
    })
    lines.push(...clearing.lines)
    oreDiffSek = clearing.oreDiffSek
  } else if (exchangeRateDifference && exchangeRateDifference !== 0) {
    // Foreign currency with exchange rate difference
    const originalSekAmount = roundOre(paymentAmount)
    // The bank leg is the stated payment, as the mark-paid preview shows it.
    const actualSekPaid = roundOre(paymentAmount - exchangeRateDifference)
    // The exchange rate difference is the residual of the two rounded legs,
    // so the entry balances whatever precision the difference arrives with:
    // rounding it on its own put an exact half öre on both sides of the bank
    // leg. Paid less than booked is a gain (Cr 3960), more a loss (Dr 7960).
    const fxSek = roundOre(originalSekAmount - actualSekPaid)

    // Debit: Clear leverantörsskulder at original booked SEK amount
    lines.push({
      account_number: '2440',
      debit_amount: originalSekAmount,
      credit_amount: 0,
      line_description: desc,
    })

    // Credit: Bank at actual SEK paid
    lines.push({
      account_number: creditAccount,
      debit_amount: 0,
      credit_amount: actualSekPaid,
      line_description: desc,
    })

    if (fxSek !== 0) lines.push(fxDifferenceLine(fxSek))
  } else {
    // Standard SEK payment
    lines.push({
      account_number: '2440',
      debit_amount: roundOre(paymentAmount),
      credit_amount: 0,
      line_description: desc,
    })

    lines.push({
      account_number: creditAccount,
      debit_amount: 0,
      credit_amount: roundOre(paymentAmount),
      line_description: desc,
    })
  }
  // The clearing builder above books the fee itself.
  if (sekClearingDebt === undefined) addSupplierBankFeeLine(lines, creditAccount, bankFeeSek)

  // The units of a foreign invoice the 2440 leg clears (the bank line's own
  // figure is the engine's, from bank_booking_context: withBankLegCurrency).
  if (options.apInInvoiceCurrency != null && !isLedgerCurrency(invoice.currency)) {
    const apLine = lines.find((l) => l.account_number === '2440' && l.debit_amount > 0)
    if (apLine) {
      Object.assign(
        apLine,
        buildCurrencyMetadata(invoice.currency, roundOre(options.apInInvoiceCurrency), invoice.exchange_rate),
      )
    }
  }

  if (defaultDimensions) {
    // Copy per line: a shared bag object would let one line's mutation
    // leak into every other line (same contract as proposal stamping).
    for (const line of lines) line.dimensions = { ...defaultDimensions }
  }

  return { description: desc, creditAccount, lines, oreDiffSek }
}

/**
 * Create the journal entry when a supplier invoice is paid (accrual method):
 * the lines of buildSupplierInvoicePaymentLines, booked in the open period of
 * the payment date. Returns null when no open period covers it.
 *
 * Posting port (step 2e): the verifikat goes through lib/posting, which
 * hands `input` to the engine unchanged and, while POSTING_EVENTS is shadow
 * or strict, records the purchase.paid event first and has the engine link
 * it to the draft before a voucher number is drawn. `posting` is what the
 * door saw (its link basis, the debt settled), called only while the port is
 * on: off, the engine gets the call it always did.
 */
export async function createSupplierInvoicePaymentEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: SupplierInvoice,
  // SEK, see SupplierInvoicePaymentLinesOptions.paymentAmount.
  paymentAmount: number,
  paymentDate: string,
  exchangeRateDifference: number | undefined,
  supplierName: string | undefined,
  paymentAccount: string,
  bankTransaction?: Pick<Transaction, 'id' | 'cash_account_id' | 'date' | 'amount' | 'currency'>,
  // Bank fee on top of the invoice (splitSupplierBankFee), booked on 6570.
  bankFeeSek?: number,
  // Pure-SEK bank match: see SupplierInvoicePaymentLinesOptions.sekClearingDebt.
  sekClearingDebt?: number,
  posting?: () => SupplierPaymentPostingContext,
  // Foreign bank match: see SupplierInvoicePaymentLinesOptions.apInInvoiceCurrency.
  apInInvoiceCurrency?: number,
): Promise<JournalEntry | null> {
  const { description, creditAccount, lines } = buildSupplierInvoicePaymentLines(invoice, {
    paymentAmount,
    exchangeRateDifference,
    supplierName,
    paymentAccount,
    bankFeeSek,
    sekClearingDebt,
    apInInvoiceCurrency,
  })
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, paymentDate)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for payment date:', paymentDate)
    return null
  }

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: paymentDate,
    description,
    source_type: 'supplier_invoice_paid',
    source_id: invoice.id,
    ...(bankTransaction ? { bank_booking_context: [bankBookingContext(bankTransaction, creditAccount)] } : {}),
    lines,
  }

  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () =>
      supplierInvoicePaymentBusinessEvent(
        invoice,
        input,
        { paymentAccount: creditAccount, generated: true, bankLine: !!bankTransaction },
        posting?.(),
      ),
    input,
  })
}

export interface SupplierInvoiceCashLinesOptions {
  supplierName?: string
  /** Payment account credited. */
  paymentAccount: string
  /**
   * SEK that actually left the bank, when the payment is matched from a bank
   * row. For a foreign-currency invoice this pins the whole entry to the
   * PAYMENT-date rate, see the kontantmetoden note below. For a SEK invoice a
   * sub-krona difference to the debt is booked on 3740 (öresavrundning). Omit
   * on the mark-paid doors, where no bank row is known: a SEK invoice with
   * display-only öresavrundning then settles at the whole-krona amount the
   * user was told to pay.
   */
  settledBankSek?: number
  /** Bank fee on top of the invoice (splitSupplierBankFee), booked on 6570. */
  bankFeeSek?: number
  /**
   * The company's momskoder (fetchChartVatTreatments), required for a
   * reverse-charge invoice (the builder throws without them): an item on an
   * account that reports ruta 20-24 itself gets no basis pair and is
   * self-assessed at that account's momssats. Unread otherwise.
   */
  chartVatTreatments?: ChartVatTreatments
}

export interface SupplierInvoiceCashLinesResult {
  /** Verifikat header text, also stamped on the expense and payment legs. */
  description: string
  lines: CreateJournalEntryLineInput[]
  /** The payment-account credit in SEK. */
  bankSek: number
  /** Öre residual booked on 3740: >0 credit (vinst), <0 debit (förlust), 0 none. */
  oreDiffSek: number
}

/**
 * The lines of the kontantmetoden payment verifikat. Pure: no DB calls.
 *
 * Single source of truth for createSupplierInvoiceCashEntry (every commit
 * door: dashboard and v1 mark-paid, dashboard and v1 match-supplier-invoice)
 * AND both previews (mark-paid/preview, match-supplier-invoice/preview), so
 * what the user approves is what gets booked. The previews used to re-model
 * the entry by hand and had drifted from it.
 *
 * Throws SupplierInvoiceFxRateMissingError (toSekOrThrow) for a foreign
 * invoice with no usable rate.
 */
export function buildSupplierInvoiceCashLines(
  invoice: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  options: SupplierInvoiceCashLinesOptions,
): SupplierInvoiceCashLinesResult {
  const { supplierName, paymentAccount: creditAccount, settledBankSek, bankFeeSek, chartVatTreatments } = options

  // Under kontantmetoden the booked affärshändelse IS the payment (BFL 5 kap:
  // "bokföring vid betalningstillfället"), so the entire verifikat is translated
  // at the PAYMENT-date rate (ÅRL 4 kap 6 §). There is no kursvinst/kursförlust
  // because no leverantörsskuld was ever carried at a historical rate: that
  // only happens under faktureringsmetoden (handled by the 2440-clearing path
  // with 7960/3960). When the caller passes the SEK that actually settled the
  // invoice, we derive the implied payment-date rate from it so the payment-
  // account credit equals the bank movement to the öre. For SEK invoices, or
  // when no settlement SEK is supplied, we keep the invoice's stored rate.
  const isForeign = invoice.currency !== 'SEK'
  const useSettlementRate =
    settledBankSek != null && settledBankSek > 0 && isForeign && invoice.total > 0
  const effectiveRate = useSettlementRate
    ? settledBankSek / invoice.total
    : invoice.exchange_rate

  // A number-less invoice is named by its ankomstnummer, so the verifikat
  // still identifies which invoice it pays (BFL 5 kap 7 §).
  const desc = buildSupplierDescription(
    'Kontantbetalning leverantörsfaktura',
    supplierInvoiceReference(invoice.supplier_invoice_number, invoice.arrival_number),
    supplierName,
  )
  const lines: CreateJournalEntryLineInput[] = []
  // Dimensions PR7: kontantmetoden books the expense at payment, same merge
  // rules as the registration entry.
  const defaultDimensions = coerceDimensionsBag(invoice.default_dimensions)
  // Expense debit lines tracked separately so a sub-öre translation residual
  // can be folded into the largest one (öresavrundning step below).
  const expenseLines: CreateJournalEntryLineInput[] = []

  // Under a VAT registration in another country the VAT is that country's, on
  // that registration's accounts, as the registration entry books it.
  const foreignVat = isForeignRegistrationPurchase(invoice)
    ? foreignRegistrationVat(invoice, items, effectiveRate, desc)
    : null
  const isReverseCharge = !foreignVat && (supplierType === 'eu_business' || supplierType === 'non_eu_business' || supplierType === 'swedish_business') && invoice.reverse_charge
  // No answer without the chart (costAccountRcBasisRate): read as "no
  // momskod", it would put a basis pair beside an account that reports
  // ruta 20-24 itself (crm#1096).
  if (isReverseCharge && !chartVatTreatments) {
    throw new Error('buildSupplierInvoiceCashLines: a reverse-charge invoice needs the company momskoder (fetchChartVatTreatments)')
  }
  // Read before the cost lines: a row that deducts only part of its fiktiv
  // moms books the rest on its own cost line, as the registration does.
  const rcByRate = isReverseCharge && chartVatTreatments
    ? groupReverseChargeByRate(items, chartVatTreatments, (item) => item.account_number, invoice.currency, effectiveRate)
    : null
  const rcNonDeductible = rcByRate ? reverseChargeNonDeductibleVat(rcByRate) : null
  const notDeducted = foreignVat?.nonDeductible ?? rcNonDeductible?.byItem

  // Aggregate expense amounts by (account, dimensions) and convert to SEK
  const expenseBuckets = groupExpenseBuckets(
    items,
    (item) => item.account_number,
    (item) => toSekOrThrow(item.line_total, invoice.currency, effectiveRate) + (notDeducted?.get(item) ?? 0),
    defaultDimensions
  )

  // Debit: Expense accounts (in SEK). Negative buckets flip to the credit
  // side (debitNatural), same rule as the registration entry.
  for (const bucket of expenseBuckets) {
    if (foreignVat && roundOre(bucket.amount) === 0) continue
    const line: CreateJournalEntryLineInput = {
      account_number: bucket.account,
      ...debitNatural(bucket.amount),
      line_description: desc,
      dimensions: bucket.dimensions,
    }
    lines.push(line)
    expenseLines.push(line)
  }

  if (foreignVat) {
    lines.push(...foreignVat.lines.map((l) => ({ ...l, dimensions: defaultDimensions })))
  } else if (rcByRate) {
    // Reverse charge: fiktiv moms entries per rate group
    // Domestic (byggtjänster etc.): 2647/26x4, EU/non-EU: 2645/26x4
    //
    // Also generate basbeloppsrader on 44xx/45xx + motkonto 4598 so SKV's
    // momsdeklaration ruta 20-24 reflects the underlying purchase amount.
    // Without these the fiktiv moms (2614/2624/2634) populates ruta 30-32
    // but ruta 20-24 stay at 0, which Skatteverket rejects with felkod
    // FK004 ("silent netting prohibited"; ML 13 kap kräver båda sidor).
    // Per-rate bucketing: see registration entry above for the FK004 rationale.
    // Drive iteration off the basis (line_total per rate): fiktiv moms is
    // always statutory base × rate; manual vat_amount overrides don't apply.
    // effectiveRate (payment-date rate under kontantmetoden) keeps the fiktiv
    // moms base consistent with the expense lines above. Under bokslutsmetoden
    // the deduction is made in the period the output moms is reported
    // (Skatteverket), so a limited one is booked here, at payment, too.
    const rcSupplierType = supplierType as 'eu_business' | 'non_eu_business' | 'swedish_business'
    for (const [rate, { base, basisBase }] of rcByRate) {
      if (rate > 0 && roundOre(base) !== 0) {
        const rcLines = generateReverseChargePurchaseLines({
          base,
          rate,
          kind: supplierInvoiceReverseChargeKind(rcSupplierType, invoice.reverse_charge_kind),
          basisBase,
          nonDeductibleVat: rcNonDeductible?.byRate.get(rate) ?? 0,
        })
        lines.push(...rcLines.map((l) => ({ ...l, dimensions: defaultDimensions })))
      }
    }
  } else if (itemsHaveVat(items, invoice.vat_treatment)) {
    // Domestic standard: Debit ingående moms per rate group (at the payment-
    // date rate when settling a foreign invoice, see effectiveRate above).
    const vatByRate = groupVatByRate(
      items,
      (vat) => toSekOrThrow(vat, invoice.currency, effectiveRate),
      invoice.vat_treatment,
    )
    lines.push(...inputVatLines(vatByRate, desc, defaultDimensions))
  }

  // Särskild löneskatt på pensionskostnader (SLP): same self-balancing
  // 7533 D / 2514 K pair as the registration entry, at the effective rate so
  // the base stays consistent with the expense lines above. Nets to zero:
  // the payment-account credit below is untouched.
  const slpBase = slpBaseSek(items, invoice.currency, effectiveRate)
  if (slpBase > 0) {
    const slpLines = generateSlpLines(slpBase)
    lines.push(...slpLines.map((l) => ({ ...l, dimensions: defaultDimensions })))
  }

  // Öresavrundning: when translating a foreign invoice at the payment-date
  // rate, per-line rounding can drift the implied bank total by an öre or two.
  // Fold that residual into the largest expense line so the payment-account
  // credit lands exactly on the SEK that left the bank (1930 reconciles to the
  // bank transaction). Immaterial to the momsdeklaration: rutor are whole
  // kronor. The |residual| ≤ 1 guard ensures we only absorb rounding noise,
  // never a real shortfall (a partial settlement is blocked upstream).
  if (useSettlementRate && expenseLines.length > 0) {
    const debitSum = lines.reduce((sum, l) => sum + l.debit_amount, 0)
    const creditSum = lines.reduce((sum, l) => sum + l.credit_amount, 0)
    const provisionalCredit = roundOre(debitSum - creditSum)
    const residual = roundOre(settledBankSek! - provisionalCredit)
    if (residual !== 0 && Math.abs(residual) <= 1) {
      const target = expenseLines.reduce((a, b) => (b.debit_amount >= a.debit_amount ? b : a))
      target.debit_amount = roundOre(target.debit_amount + residual)
    }
  }

  // Credit: payment account, balance guarantee: ensures sum(debits) === sum(credits)
  // For reverse charge, intermediate credits (2614/2624/2634) already exist, so we subtract them
  const totalDebits = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const totalCredits = lines.reduce((sum, l) => sum + l.credit_amount, 0)

  // Öresavrundning (#2852): the payment account must carry what actually
  // left the bank, not the exact öre debt, or 1930 drifts from the bank row
  // by up to 50 öre per invoice. The residual goes to 3740 (no VAT), decided
  // by the same rule as the accrual clearing path. Kontantmetoden books the
  // affärshändelse at payment, and the generated cash entry only ever settles
  // an invoice in full from a fully unpaid state (cashPartialBlockReason), so
  // the residual always belongs to this one settling verifikat. Foreign
  // invoices are untouched: their bank leg is pinned by the settlement rate.
  const settlement = resolveSupplierCashSettlement({
    invoice,
    owedSek: totalDebits - totalCredits,
    knownBankSek: isForeign ? undefined : settledBankSek,
  })
  lines.push({
    account_number: creditAccount,
    ...creditNatural(settlement.oreDiffSek !== 0 ? settlement.bankSek : totalDebits - totalCredits),
    line_description: desc,
    dimensions: defaultDimensions,
  })
  if (settlement.oreDiffSek !== 0) {
    lines.push({
      ...supplierOreRoundingLine(settlement.oreDiffSek),
      dimensions: defaultDimensions,
    })
  }
  // The fee is part of this invoice's payment: it carries the same bag.
  addSupplierBankFeeLine(lines, creditAccount, bankFeeSek, defaultDimensions)

  return {
    description: desc,
    lines,
    bankSek: settlement.bankSek,
    oreDiffSek: settlement.oreDiffSek,
  }
}

/**
 * Create journal entry for cash method (kontantmetoden)
 * Combined entry at payment time:
 *
 *   Debit  5xxx/6xxx (per item)      [line_total]
 *   Debit  2641 Ingående moms        [total VAT]
 *   Credit 1930 Företagskonto        [what left the bank]
 *   Cr/Dr  3740 Öresavrundning       [sub-krona residual, when there is one]
 *
 * Lines come from buildSupplierInvoiceCashLines, shared with the previews.
 * Posting port (step 2e): as createSupplierInvoicePaymentEntry, the
 * purchase.paid event is recorded and linked to the draft only while
 * POSTING_EVENTS is on.
 */
export async function createSupplierInvoiceCashEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: SupplierInvoice,
  items: SupplierInvoiceItem[],
  paymentDate: string,
  supplierType: string,
  supplierName: string | undefined,
  paymentAccount: string,
  // SEK that actually settled the invoice (the amount that left the bank),
  // see SupplierInvoiceCashLinesOptions.settledBankSek.
  settledBankSek?: number,
  bankTransaction?: Pick<Transaction, 'id' | 'cash_account_id' | 'date' | 'amount' | 'currency'>,
  bankFeeSek?: number,
  posting?: () => SupplierPaymentPostingContext,
  // The momskoder the caller already read (and priced the lines with); read here when absent.
  chartVatTreatments?: ChartVatTreatments,
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, paymentDate)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for payment date:', paymentDate)
    return null
  }

  const { description, lines } = buildSupplierInvoiceCashLines(invoice, items, supplierType, {
    supplierName,
    paymentAccount,
    settledBankSek,
    bankFeeSek,
    chartVatTreatments: invoice.reverse_charge
      ? (chartVatTreatments ?? await fetchChartVatTreatments(supabase, companyId))
      : undefined,
  })

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: paymentDate,
    description,
    source_type: 'supplier_invoice_cash_payment',
    source_id: invoice.id,
    ...(bankTransaction ? { bank_booking_context: [bankBookingContext(bankTransaction, paymentAccount)] } : {}),
    lines,
  }

  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () =>
      supplierInvoicePaymentBusinessEvent(
        invoice,
        input,
        { paymentAccount, generated: true, bankLine: !!bankTransaction },
        posting?.(),
      ),
    input,
  })
}

/**
 * Kontering for a supplier invoice someone paid out of their own pocket
 * (utlägg), as custom lines for registerExpenseClaim (lib/expenses). The AP
 * leg is bypassed entirely: instead of crediting 2440 and later debiting it on
 * mark-paid, the invoice's lines book straight against the person's liability
 * account:
 *
 *   Debit  5xxx/6xxx (per account + dimensions)   [line_total]
 *   Debit  2641 Ingående moms                     [VAT per rate]
 *   Credit 2893 / 2018 / 2820                     [total incl VAT]
 *
 * Amounts stay in the invoice currency: the claims service converts every
 * line at the claim rate and keeps the liability credit equal to the claim
 * total to the öre, which is what the payout flow later reimburses. That is
 * why this is a pure builder and not a second entry generator: the verifikat
 * and the expense_claims row come from the same writer as the Underlag pane.
 *
 * Reverse charge (crm#1377): who paid does not change who owes the moms. A
 * service bought from a seller abroad (an EU SaaS on the owner's own card) is
 * still the company's purchase under omvänd skattskyldighet (ML 2023:200
 * 6 kap. 33 §, 16 kap. 6 §), so the reverse-charge sets the registration
 * verifikat books (fiktiv moms 2645|2647 D / 26x4 K, the 44xx|45xx / 4598
 * basis pair, by the same groupReverseChargeByRate rule) replace the 2641
 * line, and the liability is the net the person paid. Pass `supplierType`
 * and the company's momskoder (`chartVatTreatments`, required for a
 * reverse-charge invoice) for that. In the invoice currency like every other
 * line, so the claims service converts the fiktiv moms at the claim rate
 * together with its base.
 */
export function buildSupplierInvoicePrivatelyPaidLines(
  invoice: Pick<
    SupplierInvoice,
    'default_dimensions' | 'vat_treatment' | 'registration_purchase' | 'currency' | 'reverse_charge' | 'reverse_charge_kind'
  >,
  items: SupplierInvoiceItem[],
  liabilityAccount: string,
  description: string,
  options: { supplierType?: string | null; chartVatTreatments?: ChartVatTreatments } = {},
): ExpenseClaimLineInput[] {
  const lines: ExpenseClaimLineInput[] = []
  // Dimensions PR7: this IS the utlägg path, billable-expense-to-project
  // tagging rides the same merge rules as the registration entry.
  const defaultDimensions = coerceDimensionsBag(invoice.default_dimensions)

  // Omvänd skattskyldighet: the seller charged no moms, so there is no 2641;
  // the buyer self-assesses per rate group exactly as the registration
  // verifikat does (supplierInvoiceRowLines). Rate 1 keeps the amounts in
  // the invoice currency, as the cost lines below. Read first: a row that
  // deducts only part of its fiktiv moms books the rest on its cost line.
  const foreignVat = isForeignRegistrationPurchase(invoice)
    ? foreignRegistrationVat(invoice, items, 1, description)
    : null
  const reverseCharge = !foreignVat && isSupplierInvoiceReverseCharge(invoice, options.supplierType)
  const chart = options.chartVatTreatments
  if (reverseCharge && !chart) {
    throw new Error('buildSupplierInvoicePrivatelyPaidLines: a reverse-charge invoice needs the company momskoder (fetchChartVatTreatments)')
  }
  const rcByRate = reverseCharge && chart
    ? groupReverseChargeByRate(items, chart, (item) => item.account_number, invoice.currency, 1)
    : null
  const rcNonDeductible = rcByRate ? reverseChargeNonDeductibleVat(rcByRate) : null
  const notDeducted = foreignVat?.nonDeductible ?? rcNonDeductible?.byItem

  // Debit: expense accounts, aggregated per (account, dimensions). A bucket
  // that nets below zero (discount rows) becomes a credit so every line keeps
  // exactly one side; an empty bucket is dropped.
  const expenseBuckets = groupExpenseBuckets(
    items,
    (item) => item.account_number,
    (item) => (item.line_total ?? 0) + (notDeducted?.get(item) ?? 0),
    defaultDimensions
  )
  for (const bucket of expenseBuckets) {
    const amount = roundOre(bucket.amount)
    if (amount === 0) continue
    lines.push({
      account_number: bucket.account,
      ...debitNatural(amount),
      line_description: description,
      dimensions: bucket.dimensions,
    })
  }

  if (foreignVat) {
    for (const l of foreignVat.lines) lines.push({ ...l, dimensions: defaultDimensions })
  } else if (rcByRate) {
    const kind = supplierInvoiceReverseChargeKind(
      options.supplierType as 'eu_business' | 'non_eu_business' | 'swedish_business',
      invoice.reverse_charge_kind,
    )
    for (const [rate, { base, basisBase }] of rcByRate) {
      if (rate > 0 && roundOre(base) !== 0) {
        const nonDeductibleVat = rcNonDeductible?.byRate.get(rate) ?? 0
        for (const l of generateReverseChargePurchaseLines({ base, rate, kind, basisBase, nonDeductibleVat })) {
          lines.push({
            account_number: l.account_number,
            debit_amount: l.debit_amount,
            credit_amount: l.credit_amount,
            line_description: l.line_description,
            dimensions: defaultDimensions,
          })
        }
      }
    }
  } else if (itemsHaveVat(items, invoice.vat_treatment)) {
    // Ingående moms per rate group (mixed-rate kvitto support), by the same
    // rule as the AP paths (groupVatByRate, inputVatLines) without the SEK
    // conversion. Gated on the same vat_treatment contract: an exempt or
    // export kvitto has no moms to lift off, so its gross belongs on the cost
    // account.
    const vatByRate = groupVatByRate(items, (vat) => vat, invoice.vat_treatment)
    lines.push(...inputVatLines(vatByRate, description, defaultDimensions))
  }

  // Särskild löneskatt på pensionskostnader (SLP): same self-balancing
  // 7533 D / 2514 K pair as the registration entry. Nets to zero, so the
  // liability account below still carries exactly the expense + VAT total.
  // generateSlpLines is pure arithmetic, so the invoice-currency base is fine.
  let slpBase = 0
  for (const item of items) {
    if (item.apply_slp === true && isSlpPensionAccount(item.account_number)) {
      slpBase += item.line_total ?? 0
    }
  }
  if (slpBase > 0) {
    for (const l of generateSlpLines(slpBase)) {
      lines.push({
        account_number: l.account_number,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        line_description: l.line_description,
        dimensions: defaultDimensions,
      })
    }
  }

  // Credit: the person's liability, balance guarantee. Existing credits (the
  // SLP 2514 leg, the 26x4 and 4598 legs of a reverse charge, a discount
  // bucket) are subtracted so the pairs never inflate what the person is
  // owed: same guarantee shape as the registration entry's 2440 line.
  const totalDebits = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const totalCredits = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  lines.push({
    account_number: liabilityAccount,
    ...creditNatural(totalDebits - totalCredits),
    line_description: description,
    dimensions: defaultDimensions,
  })

  return lines
}

/**
 * The account expense_claims.expense_account records for a supplier invoice
 * paid privately: the largest cost line's. The column holds one account (the
 * Underlag pane books one receipt to one account); the full breakdown lives
 * on the verifikat lines. First line wins a tie.
 */
export function largestExpenseAccount(items: SupplierInvoiceItem[]): string {
  let best: SupplierInvoiceItem | null = null
  for (const item of items) {
    if (!best || Math.abs(item.line_total ?? 0) > Math.abs(best.line_total ?? 0)) best = item
  }
  return best?.account_number ?? ''
}

/**
 * Create the journal entry for a supplier credit note: the original's
 * registration turned around.
 *
 *   Debit  2440 Leverantörsskulder            [what the registration credited]
 *   Credit 5xxx/6xxx (per account, dimensions) [line_total]
 *   Credit 2641 Ingående moms (per rate)       [VAT per rate]
 *
 * Every line is one buildSupplierInvoiceRowLines books for the same rows,
 * on the other side: the cost lines, the ingående moms, the reverse-charge
 * sets (2645/2647 and 26x4, 44xx/45xx and 4598, so rutor 20-24, 30-32 and 48
 * fall back by what the registration put in them) and the SLP pair. A row the
 * original books as a credit (a rabatt, an öresavrundning downwards, the
 * output side of a reverse charge stored as a row) is debited here, so the
 * original and a full credit note net to zero on every account and dimension
 * cell, 2440 included. Taking each line's absolute value instead credited
 * such a row a second time and debited 2440 by more than the original
 * credited.
 *
 * `items` are the ORIGINAL invoice's rows, signed as the original books them:
 * deferred lines then reverse against the 17xx interim account they were
 * registered on (the schedule's posted dissolutions are stornoed separately by
 * cancelSchedulesForSource), and the item bags against the same dimension
 * cells, while the credit note's own default_dimensions (copied from the
 * original at credit time) ride the 2440, moms and reverse-charge lines.
 * Scaled-down rows reverse a part the same way, each row on its own side.
 *
 * `invoicePayableSek` is what the original owes in SEK (its total_sek). When
 * given, the lines must move 244x by it, the original's own 244x rows
 * included, to within supplierRowsPayableToleranceSek; otherwise
 * SupplierCreditNoteRowsMismatchError is thrown and nothing is posted
 * (buildSupplierCreditNoteLines, which creditSupplierInvoice also asks before
 * it writes anything: assertSupplierCreditNoteRowsMatchPayable).
 */
export async function createSupplierCreditNoteEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  creditNote: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  supplierName?: string,
  invoicePayableSek?: number | null,
  posting?: () => SupplierInvoicePostingContext,
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, creditNote.invoice_date)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for credit note date:', creditNote.invoice_date)
    return null
  }

  const desc = buildSupplierDescription('Kreditfaktura leverantör', creditNote.supplier_invoice_number, supplierName, `(ankomstnr ${creditNote.arrival_number})`)
  const lines = await buildSupplierCreditNoteLines(
    supabase, companyId, creditNote, items, supplierType, desc, invoicePayableSek,
  )

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: creditNote.invoice_date,
    description: desc,
    source_type: 'supplier_credit_note',
    source_id: creditNote.id,
    lines,
  }

  // Posting port (step 2d), as the registration: the purchase.credited event
  // is recorded and linked to the draft only while POSTING_EVENTS is on.
  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => supplierCreditNoteBusinessEvent(creditNote, posting?.()),
    input,
  })
}

/**
 * The rule createSupplierCreditNoteEntry holds a credit note to, asked before
 * there is a credit note: resolves when the reversal of `items` moves 244x by
 * `invoicePayableSek`, throws SupplierCreditNoteRowsMismatchError when it
 * does not. The same lines and the same comparison as the posting path
 * (buildSupplierCreditNoteLines), so the two cannot disagree; nothing is
 * posted or written. `original` is the invoice to be credited.
 */
export async function assertSupplierCreditNoteRowsMatchPayable(
  supabase: SupabaseClient,
  companyId: string,
  original: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  invoicePayableSek: number | null,
): Promise<void> {
  await buildSupplierCreditNoteLines(supabase, companyId, original, items, supplierType, '', invoicePayableSek)
}

/**
 * The lines of a supplier credit note's verifikat, with the payable rule
 * applied: every line buildSupplierInvoiceRowLines books for `items` on the
 * other side, and 2440 by their balance. Posts nothing; the company's
 * momskoder are read only for a reverse-charge invoice.
 *
 * `header` is the credit note, or the original it is copied from
 * (buildSupplierCreditNoteRow): currency, rate, moms treatment and dimension
 * bag are the same on both, so the amounts are too.
 */
async function buildSupplierCreditNoteLines(
  supabase: SupabaseClient,
  companyId: string,
  header: SupplierInvoice,
  items: SupplierInvoiceItem[],
  supplierType: string,
  desc: string,
  invoicePayableSek?: number | null,
): Promise<CreateJournalEntryLineInput[]> {
  const lines = (await buildSupplierInvoiceRowLines(supabase, companyId, header, items, supplierType, desc))
    .map((line) => ({ ...line, debit_amount: line.credit_amount, credit_amount: line.debit_amount }))

  // Debit: Leverantörsskulder, balance guarantee: what the registration
  // credited. An original whose rows net below zero was booked with 2440 on
  // the debit side, so its credit note credits it. Rows that carry the skuld
  // themselves (a 244x row) net to zero and need no skuld line of 0.
  const totalCredits = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  const totalDebits = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  if (roundOre(totalCredits - totalDebits) !== 0) {
    lines.unshift({
      account_number: '2440',
      ...debitNatural(totalCredits - totalDebits),
      line_description: desc,
      dimensions: coerceDimensionsBag(header.default_dimensions),
    })
  }

  if (typeof invoicePayableSek === 'number' && Number.isFinite(invoicePayableSek)) {
    const rowsPayableSek = roundOre(lines
      .filter((l) => l.account_number.startsWith('244'))
      .reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0))
    const gapSek = Math.abs(roundOre(rowsPayableSek - invoicePayableSek))
    if (gapSek > supplierRowsPayableToleranceSek(header, items.length)) {
      throw new SupplierCreditNoteRowsMismatchError(rowsPayableSek, roundOre(invoicePayableSek))
    }
  }

  return lines
}
