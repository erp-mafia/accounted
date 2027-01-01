import { bankBookingContext } from '@/lib/bookkeeping/bank-booking-context'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { fiscalPeriodForBooking, fiscalPeriodForInvoiceIssue, type FiscalPeriodLookup } from './booking-period'
import { findFiscalPeriod } from './engine'
import { coerceDimensionsBag } from './dimension-resolver'
import { clearedSek, creditNoteIssueOre, fetchOreRoundingAccountOff, statedSettlement } from './ledger-carried-sek'
import { bookedOreRounding, fxDifferenceLine, oreRoundingLine, oreSettlementResidual } from './ore-rounding'
import { partlyCredited, remainderToPay, roundingLeftToPay } from './invoice-open-amount'
import { getDisplayTotal, hasOreToRound } from './invoice-rounding'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { ORE_TOLERANCE, equalOre, roundOre, sumOre } from '@/lib/money'
import { invoiceNumberOf } from './invoice-number'
import { postingPort } from '@/lib/posting/port'
import { assertAccruedIncomeLinesBookable } from './accruals/accrued-cost-guard'
import {
  creditNoteBusinessEvent,
  invoicePaymentBusinessEvent,
  invoiceRegistrationBusinessEvent,
  type InvoicePaymentPostingContext,
  type InvoicePostingContext,
} from './invoice-business-events'
import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  CompanySettings,
  CreateJournalEntryInput,
  Transaction,
  CreateJournalEntryLineInput,
  EntityType,
  Invoice,
  JournalEntry,
} from '@/types'

const log = createLogger('invoice-entries')

// INVOICE_FX_RATE_MISSING, InvoiceFxRateMissingError, getRevenueAccount and
// getOutputVatAccount live in ./invoice-accounts (pure, no engine import):
// the client-side proposal helpers (propose-send-lines, propose-payment-lines)
// need only those, and importing them from here dragged the engine, the
// account backfill and with it the full BAS chart into the browser bundle.
export { getOutputVatAccount, getRevenueAccount } from './invoice-accounts'
// The pure line builders live in ./invoice-lines so the browser can run them
// (the payment dialog proposes the kontantmetoden entry with
// buildInvoiceCashLines, the send dialog the registration or credit-note entry);
// this module keeps the engine wrappers that book them.
import {
  buildCreditNoteLines,
  buildInvoiceCashLines,
  buildInvoiceDescription,
  buildInvoiceRegistrationLines,
  creditNoteDeductionSplit,
  headerToSekOrThrow,
  installmentOutputVat,
  invoiceCashBankSek,
  splitDeductionShare,
  withInvoiceNumber,
  type IssueOreRounding,
  type StatedOreRounding,
} from './invoice-lines'
export { buildInvoiceCashLines, buildInvoiceCashPartialLines } from './invoice-lines'

/**
 * Create journal entry when an invoice is created (status != draft)
 *
 * Supports mixed VAT rates per line item. Groups items by vat_rate
 * and creates separate revenue + VAT lines per rate.
 *
 * Standard domestic invoice (25% VAT):
 *   Debit  1510 Kundfordringar     [total incl VAT]
 *   Credit 30xx Försäljning         [subtotal per rate]
 *   Credit 26xx Utgående moms       [vat per rate]
 *
 * EU reverse charge:
 *   Debit  1510 Kundfordringar     [subtotal]
 *   Credit 3308 Försäljning tjänst EU [subtotal]
 *
 * Export (non-EU):
 *   Debit  1510 Kundfordringar     [subtotal]
 *   Credit 3305 Försäljning tjänst Export [subtotal]
 *
 * Posting port (step 2f): the verifikat goes through lib/posting, which
 * hands `input` to the engine unchanged and, while POSTING_EVENTS is shadow
 * or strict, records the sale.invoiced event first and has the engine link
 * it to the draft before a voucher number is drawn. `options.posting` is what
 * the door saw (its link basis), called only while the port is on: off, the
 * engine gets the call it always did.
 */
export async function createInvoiceJournalEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice,
  entityType: EntityType = 'enskild_firma',
  customerName?: string,
  /**
   * Overrides for non-standard sales that still book identically to a customer
   * invoice. Used by self-billing received (mottagen självfaktura): the
   * verifikation should read "Självfaktura <external number>" rather than
   * "Kundfaktura <our number>", and the number tag must be the counterparty's
   * external number because the row has no own `invoice_number`.
   *
   * customLines: user-edited rows from the send dialog. Booked as they are
   * (caller validates balance), but for the number of an invoice that had none
   * when they were made (withInvoiceNumber); line generation is skipped entirely.
   */
  options?: InvoiceJournalEntryOptions & { posting?: () => InvoicePostingContext }
): Promise<JournalEntry | null> {
  const input = await buildInvoiceJournalEntryInput(supabase, companyId, invoice, entityType, customerName, {
    ...options,
    findPeriod: fiscalPeriodForInvoiceIssue,
  })
  if (!input) return null
  const userEditedLines = !!options?.customLines && options.customLines.length > 0
  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => invoiceRegistrationBusinessEvent(invoice, options?.posting?.(), { userEditedLines }),
    input,
  })
}

export interface InvoiceJournalEntryOptions {
  descriptionPrefix?: string
  numberOverride?: string | null
  customLines?: CreateJournalEntryLineInput[]
  /** How the date's year is found; the booking and its dry run pass the lookups of booking-period.ts. */
  findPeriod?: FiscalPeriodLookup
}

/**
 * The verifikat createInvoiceJournalEntry would post, without posting it: the
 * fiscal period lookup (and, for an upplupen intäkt on 17xx, the lock state
 * of its month-ends) are the only database reads, and nothing is written.
 * The deferred "Bokför" dry run previews these lines. Returns null when no
 * open fiscal period covers invoice_date. Throws the same generator errors
 * (InvoiceFxRateMissingError, AccruedIncomePeriodInvalidError,
 * AccruedIncomePeriodLockedError) the committing path throws.
 */
export async function buildInvoiceJournalEntryInput(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Invoice,
  entityType: EntityType,
  customerName?: string,
  options?: InvoiceJournalEntryOptions
): Promise<CreateJournalEntryInput | null> {
  const fiscalPeriodId = await (options?.findPeriod ?? findFiscalPeriod)(supabase, companyId, invoice.invoice_date)
  if (fiscalPeriodId === null) {
    log.warn('No open fiscal period found for invoice date:', invoice.invoice_date)
    return null
  }

  if (options?.customLines && options.customLines.length > 0) {
    return {
      fiscal_period_id: fiscalPeriodId,
      entry_date: invoice.invoice_date,
      description: buildInvoiceDescription(
        options?.descriptionPrefix ?? 'Kundfaktura',
        options?.numberOverride ?? invoice.invoice_number,
        customerName,
        invoice.id,
      ),
      source_type: 'invoice_created',
      source_id: invoice.id,
      lines: withInvoiceNumber(options.customLines, invoice),
    }
  }

  // An upplupen intäkt (17xx line, #62) books its months right after this
  // entry: refuse here, before the 17xx credit exists, when one of those
  // months cannot take its entry (every door that books a sale reaches this
  // point). User-edited lines above book as reviewed and get no schedule.
  await assertAccruedIncomeLinesBookable(supabase, companyId, invoice.invoice_date, invoice.items ?? [])

  // The issue books what the invoice asks for: 1510 at the rounded "Att
  // betala", the öresavrundning on 3740 (issueOreRoundingDelta).
  const lines = buildInvoiceRegistrationLines(invoice, entityType, options?.numberOverride, {
    oreRounding: await issueOreRoundingOf(supabase, companyId, invoice),
  })

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: invoice.invoice_date,
    description: buildInvoiceDescription(
      options?.descriptionPrefix ?? 'Kundfaktura',
      options?.numberOverride ?? invoice.invoice_number,
      customerName,
      invoice.id,
    ),
    source_type: 'invoice_created',
    source_id: invoice.id,
    lines,
  }

  return input
}

/**
 * How an invoice's issue verifikat books its öresavrundning (IssueOreRounding):
 * the invoice's own choice, else the company setting, as getAmountToPay reads
 * them for the "Att betala" the invoice prints. An issued invoice carries its
 * choice (invoices_freeze_ore_rounding), so the setting is read only for a row
 * without one whose amount the setting can change: a SEK total with öre, not
 * a received självfaktura or a ROT/RUT invoice (issueOreRoundingDelta).
 *
 * Undefined, the issue books the exact total: also when the company has
 * switched 3740 off in its kontoplan. The engine refuses an inactive account,
 * and an invoice must still issue; its öre then lands on 3740 at payment, as
 * before. A missing 3740 is seeded by the engine (standard BAS). Throws on a
 * read error: the sale is never booked on a guessed setting.
 */
async function issueOreRoundingOf(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'currency' | 'ore_rounding' | 'total' | 'is_self_billed' | 'deduction_total'>,
): Promise<IssueOreRounding | undefined> {
  if ((Number(invoice.deduction_total) || 0) > 0) return undefined
  return statedOreRoundingOf(supabase, companyId, invoice)
}

/**
 * The öresavrundning in the "Att betala" an invoice prints, for a verifikat
 * that books it, undefined when it books none: no öre, rounding off, 3740
 * switched off, or a received självfaktura, which is the buyer's document. A
 * ROT/RUT invoice rounds here too: what the customer pays is the rounded total
 * less the deduction (getAmountToPay).
 *
 * `shown`: a person approved the verifikat with the öresavrundning in it, or
 * without. It is booked so, whatever has been set since; a 3740 switched off
 * since is the engine's to refuse.
 *
 * `paysStatedAmount`: whether a payment is of that "Att betala". Asked last:
 * without a rounding there is only one amount it can be of.
 */
export async function statedOreRoundingOf(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'currency' | 'ore_rounding' | 'total' | 'is_self_billed'>,
  shown?: boolean,
  paysStatedAmount?: () => Promise<boolean>,
): Promise<StatedOreRounding | undefined> {
  if (invoice.is_self_billed || !hasOreToRound(invoice)) return undefined
  if (shown !== undefined) return shown ? { company: { ore_rounding: true } } : undefined
  let company: Pick<CompanySettings, 'ore_rounding'> | null = null
  if (invoice.ore_rounding == null) {
    const { data, error } = await supabase
      .from('company_settings')
      .select('ore_rounding')
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw dbError(error, 'company öresavrundning')
    company = (data as Pick<CompanySettings, 'ore_rounding'> | null) ?? null
  }
  if (!getDisplayTotal(invoice, company).applies) return undefined
  if (await fetchOreRoundingAccountOff(supabase, companyId)) return undefined
  if (paysStatedAmount && !(await paysStatedAmount())) return undefined
  return { company }
}

/**
 * statedOreRoundingOf for a payment that clears 1510 without a bank row
 * (buildInvoicePaymentLines' `oreRounding`), undefined when the öre are not
 * this payment's to book: the issue verifikat booked them, so 1510 carries the
 * rounded amount (`carried_sek`), or a credit note took part of the invoice,
 * whose rest is paid to the öre (remainderToPay). Part payments leave them to
 * the last payment: 500 of 999,75 leaves 499,75, which is paid with 500.
 */
export async function paymentOreRoundingOf(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Invoice & { carried_sek?: number | null },
  shown?: boolean,
  paysStatedAmount?: () => Promise<boolean>,
): Promise<StatedOreRounding | undefined> {
  const outstanding = invoiceOutstandingAmount(invoice)
  if (!roundingLeftToPay(invoice, outstanding)) return undefined
  if (bookedOreRounding(outstanding, invoice.carried_sek) !== 0) return undefined
  return statedOreRoundingOf(supabase, companyId, invoice, shown, paysStatedAmount)
}

/**
 * What the customer still owes on an invoice, in invoice currency:
 * remaining_amount when the row carries it, else total minus paid_amount.
 * remaining_amount is written as total minus the ROT/RUT deduction at
 * creation (build-invoice-write.ts) and decremented per payment, so it is the
 * one figure that already knows about both partial payments and the 1513
 * share. Never falls back to the bare total when paid_amount is present.
 */
function invoiceOutstandingAmount(invoice: Invoice): number {
  const inv = invoice as Invoice & {
    remaining_amount?: number | null
    paid_amount?: number | null
    deduction_total?: number | null
    deduction_reclaimed_total?: number | null
  }
  // A payment is being booked, so a stored 0 cannot mean "settled": rows
  // written by paths that bypass buildInvoiceWriteData (imports, sandbox seed,
  // legacy migrations) leave the NOT NULL DEFAULT 0 in place. Treat 0 as
  // unmaintained and derive: total minus prior payments minus the ROT/RUT
  // share that was never the customer's to pay.
  if (typeof inv.remaining_amount === 'number' && Number.isFinite(inv.remaining_amount) && inv.remaining_amount > 0) {
    return roundOre(inv.remaining_amount)
  }
  const paid = typeof inv.paid_amount === 'number' ? inv.paid_amount : 0
  const deduction = typeof inv.deduction_total === 'number' ? inv.deduction_total : 0
  // A refused deduction (rot_rut_reclaim) is the customer's again: same
  // formula as invoiceCustomerShare and the SQL INSERT guard.
  const reclaimed =
    typeof inv.deduction_reclaimed_total === 'number' ? inv.deduction_reclaimed_total : 0
  return roundOre(invoice.total - paid - deduction + reclaimed)
}

/**
 * The lines of the payment verifikat createInvoicePaymentJournalEntry posts,
 * as a pure function so a preview shows exactly what the mark-paid doors
 * book: the settlement account debited and 1510 credited for what is still
 * outstanding (remaining_amount, net of the ROT/RUT share), or the partial
 * `paymentAmount`. A foreign invoice clears what 1510 carries when the caller
 * read it (`carried_sek`, carriedSekOf), so nothing is stranded on a paid
 * invoice. An exchange-rate difference is measured from the rate: the bank takes
 * that figure plus the difference and the gap to what 1510 gives up is the
 * 3960/7960 line (statedSettlement).
 * `oreRounding` (paymentOreRoundingOf): no bank row says what arrived, and the
 * customer paid the "Att betala" that the invoice prints. The payment account
 * takes that amount, 1510 gives up its exact one and 3740 takes the öre, as
 * the payment dialog proposes (proposePaymentLines). Of a part-paid invoice it
 * is what is left of that amount (remainderToPay), less the öre its payments
 * have taken already (`payment_ore`, withPaymentOre). A stated
 * `exchangeRateDifference` says what arrived, so nothing is rounded then.
 * `receivedSek`: the kronor that arrived without a bank row (debt collection)
 * when they settle a SEK invoice in full. The payment account takes them, 1510
 * gives up all it carries, and 3740 takes the öre between the two.
 * Throws InvoiceFxRateMissingError for a foreign amount without a rate, like
 * the booking itself.
 */
export function buildInvoicePaymentLines(
  invoice: Invoice & { carried_sek?: number | null; payment_ore?: number | null },
  customerName: string | undefined,
  settlementAccountNumber: string,
  exchangeRateDifference?: number,
  paymentAmount?: number,
  oreRounding?: StatedOreRounding,
  receivedSek?: number,
): { description: string; lines: CreateJournalEntryLineInput[] } {
  const isPartial = paymentAmount != null
  const received = isPartial || !isKronorCurrency(invoice.currency) ? undefined : receivedSek
  const desc = buildInvoiceDescription(
    isPartial ? 'Delbetalning kundfaktura' : 'Inbetalning kundfaktura',
    invoiceNumberOf(invoice),
    customerName,
    invoice.id,
  )
  // Dimensions PR7: the payment voucher re-propagates the linked invoice's
  // default bag onto every leg: incl. the FX result lines, so a project's
  // kursvinst/kursförlust stays inside the project P&L.
  const defaultDimensions = coerceDimensionsBag(invoice.default_dimensions)

  // When paymentAmount is provided, use it for the 1930/1510 line amounts.
  // Otherwise the payment settles what is still outstanding on the invoice:
  // remaining_amount (total minus prior partial payments minus any ROT/RUT
  // deduction, which sits on 1513 and is never the customer's to pay). Booking
  // invoice.total here, as this path did before, credited 1510 for money that
  // never arrived: 1510 went negative by the avdrag on every ROT/RUT invoice
  // settled through mark-paid without lines, and 1930 was overstated by the
  // same amount. Strict conversion on all three: a rate-less foreign payment
  // would otherwise clear 1510 with the raw foreign number relabelled as
  // kronor (balanced against an equally wrong 1930 debit, so nothing
  // downstream could catch it). A fully outstanding invoice still converts via
  // total_sek exactly as before, so legacy rows without a rate keep working.
  const outstanding = invoiceOutstandingAmount(invoice)
  const settlesFullTotal = Math.abs(outstanding - invoice.total) < 0.005
  const sekAtRate = isPartial
    ? headerToSekOrThrow(paymentAmount, null, invoice.currency, invoice.exchange_rate)
    : settlesFullTotal
      ? headerToSekOrThrow(invoice.total, invoice.total_sek, invoice.currency, invoice.exchange_rate)
      : headerToSekOrThrow(outstanding, null, invoice.currency, invoice.exchange_rate)
  // A SEK invoice carries a ledger figure only when its issue verifikat booked
  // the öresavrundning (carriedSekOf): the settlement of the whole remainder
  // clears that figure, so the öre are not booked twice, while a kronor part
  // payment clears its own kronor and never a share of it.
  const kronorPart = isPartial && isKronorCurrency(invoice.currency) && paymentAmount < outstanding - ORE_TOLERANCE
  const bookedSekAmount =
    invoice.carried_sek != null && !kronorPart
      ? clearedSek({
          amount: paymentAmount ?? outstanding,
          remaining: outstanding,
          carried: invoice.carried_sek,
          rate: invoice.exchange_rate ?? 0,
        })
      : sekAtRate
  // A kronor remainder in whole kronor while 1510 still carries the issue's
  // öre (a part payment paid them), and the rest of an invoice credited in
  // part, with öre or without: the customer pays what the invoice asks for
  // (remainderToPay), 1510 gives up what it carries and 3740 takes the gap,
  // only öresavrundning (inside the öre band). Without a gap the two are one
  // figure: 500,25 left of 1 000 once 499,75 is paid. Any other remainder
  // with öre keeps the rounded figure 1510 carries on the bank, as before.
  const restSek = paymentAmount ?? remainderToPay({ ...invoice, remaining_amount: outstanding }, oreRounding?.company)
  const exactRest =
    invoice.carried_sek != null &&
    !kronorPart &&
    isKronorCurrency(invoice.currency) &&
    !exchangeRateDifference &&
    (Number.isInteger(roundOre(paymentAmount ?? outstanding)) || partlyCredited(invoice)) &&
    oreSettlementResidual(bookedSekAmount, restSek) !== 0
  const settled = received !== undefined
    ? { bankSek: roundOre(received), gainSek: 0 }
    : exactRest
      ? { bankSek: roundOre(restSek), gainSek: 0 }
      : statedSettlement({
          cleared: bookedSekAmount,
          sekAtRate,
          difference: isPartial ? undefined : exchangeRateDifference,
        })
  const { gainSek } = settled
  const statedOre = oreRounding && !isPartial && !exchangeRateDifference ? roundOre(restSek - outstanding) : 0
  const roundedSek = roundOre(settled.bankSek + statedOre)
  // Öre that round down to nothing are paid as they are.
  const bankSek = roundedSek > 0 ? roundedSek : settled.bankSek

  // Debit the settlement account (bank by default) at the SEK received, credit
  // kundfordringar at the SEK booked. Received more than booked is a gain
  // (Cr 3960), less a loss (Dr 7960).
  const lines: CreateJournalEntryLineInput[] = [
    { account_number: settlementAccountNumber, debit_amount: bankSek, credit_amount: 0, line_description: desc },
    { account_number: '1510', debit_amount: 0, credit_amount: roundOre(bookedSekAmount), line_description: desc },
  ]
  if (gainSek !== 0) lines.push(fxDifferenceLine(gainSek))
  // What arrived is planned against the remainder (planInvoicePayment), so its
  // gap to what 1510 carries is the payment's öre and any the issue booked.
  const ore = received !== undefined
    ? roundOre(bookedSekAmount - bankSek)
    : exactRest || statedOre !== 0
      ? oreSettlementResidual(bookedSekAmount, bankSek)
      : 0
  if (ore !== 0) lines.push(oreRoundingLine(ore, 'customer'))

  if (defaultDimensions) {
    // Copy per line: a shared bag object would let one line's mutation
    // leak into every other line (same contract as proposal stamping).
    for (const line of lines) line.dimensions = { ...defaultDimensions }
  }

  return { description: desc, lines }
}

/**
 * Create journal entry when an invoice is marked as paid
 *
 *   Debit  1930 Företagskonto       [total]
 *   Credit 1510 Kundfordringar      [total]
 *
 * `settlementAccountNumber` overrides the debit side for payments that land
 * somewhere other than the bank account: e.g. '1686' (Fordringar för
 * kontokort) when a Stripe payment settles into the PSP balance and only
 * reaches 1930 with the later payout.
 *
 * Posting port (step 2f-2): the verifikat goes through lib/posting, which
 * hands `input` to the engine unchanged and, while POSTING_EVENTS is shadow
 * or strict, records the sale.payment_received event first and has the
 * engine link it to the draft before a voucher number is drawn. `posting` is
 * what the door saw (its link basis and the debt the payment settles),
 * called only while the port is on: off, the engine gets the call it always
 * did.
 *
 * `options.paysStatedAmount` and `options.oreRoundingShown`, as
 * createInvoiceCashEntry's: a person says that the invoice is paid
 * (paymentOreRoundingOf). `options.receivedSek`: buildInvoicePaymentLines'.
 */
export async function createInvoicePaymentJournalEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice & { carried_sek?: number | null; payment_ore?: number | null },
  paymentDate: string,
  exchangeRateDifference: number | undefined,
  customerName: string | undefined,
  paymentAmount: number | undefined,
  settlementAccountNumber: string,
  bankTransaction?: Pick<Transaction, 'id' | 'cash_account_id' | 'date' | 'amount' | 'currency'>,
  posting?: () => InvoicePaymentPostingContext,
  options: { paysStatedAmount?: () => Promise<boolean>; oreRoundingShown?: boolean; receivedSek?: number } = {},
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, paymentDate)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for payment date:', paymentDate)
    return null
  }

  const { description: desc, lines } = buildInvoicePaymentLines(
    invoice, customerName, settlementAccountNumber, exchangeRateDifference, paymentAmount,
    options.paysStatedAmount
      ? await paymentOreRoundingOf(supabase, companyId, invoice, options.oreRoundingShown, options.paysStatedAmount)
      : undefined,
    options.receivedSek,
  )

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: paymentDate,
    description: desc,
    source_type: 'invoice_paid',
    source_id: invoice.id,
    ...(bankTransaction ? { bank_booking_context: [bankBookingContext(bankTransaction, settlementAccountNumber)] } : {}),
    lines,
  }

  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () =>
      invoicePaymentBusinessEvent(
        invoice,
        input,
        { paymentAccount: settlementAccountNumber, generated: true, bankLine: !!bankTransaction },
        posting?.(),
      ),
    input,
  })
}

/**
 * Create journal entry for a credit note (reversed version of original invoice entry)
 * Supports per-item VAT rates with reversed debit/credit sides.
 *
 *   Debit  30xx Försäljning         [subtotal per rate]
 *   Debit  26xx Utgående moms       [vat per rate]
 *   Credit 1510 Kundfordringar      [total]
 *   Dr/Cr  3740 Öresavrundning      [only when the original's issue or payment booked it]
 *
 * A full credit mirrors exactly the öresavrundning its original booked, at
 * issue or when it was paid (creditNoteIssueOre, read from the ledger), so
 * the pair nets to zero on 1510 and 3740; an original that booked none is
 * credited at the exact amounts. A partial credit, and a full one of a paid
 * invoice, book what they print: the exact amounts, and the öre they take back
 * (credited_ore_rounding).
 */
export async function createCreditNoteJournalEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  creditNote: Invoice,
  entityType: EntityType = 'enskild_firma',
  customerName?: string,
  /**
   * Original voucher reference (e.g. "A-42") to embed in the JE description and
   * line-level descriptions. BFL 5 kap. 5 § requires a correction to point back
   * to the corrected verifikation; the invoice number alone is insufficient
   * because it doesn't identify the entry in the verifikationsserie.
   */
  originalVoucherRef?: string,
  /** What the door saw, read by the posting port only while POSTING_EVENTS is on. */
  posting?: () => InvoicePostingContext,
  /** See buildCreditNoteLines' options.deductionBookedSek. */
  options: { deductionBookedSek?: number | null } = {},
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForInvoiceIssue(supabase, companyId, creditNote.invoice_date)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for credit note date:', creditNote.invoice_date)
    return null
  }

  // A credit of part of the share (the customer's, and what a payout booked)
  // takes back only that moms, and has no issue rounding to mirror.
  const partOfShare = creditNoteDeductionSplit(creditNote, options.deductionBookedSek) !== null
  const issueOre = partOfShare ? 0 : await creditNoteIssueOre(supabase, companyId, creditNote)
  const lines = buildCreditNoteLines(creditNote, entityType, originalVoucherRef, {
    ...options,
    ...(issueOre !== 0 ? { oreRounding: { mirror: issueOre } } : {}),
  })

  const baseDescription = buildInvoiceDescription('Kreditfaktura', creditNote.invoice_number, customerName, creditNote.id)
  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: creditNote.invoice_date,
    description: originalVoucherRef
      ? `${baseDescription} (avser verifikation ${originalVoucherRef})`
      : baseDescription,
    source_type: 'credit_note',
    source_id: creditNote.id,
    lines,
  }

  // Posting port (step 2f), as the registration: the sale.credited event is
  // recorded and linked to the draft only while POSTING_EVENTS is on.
  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => {
      const vat = Math.abs(installmentOutputVat(input.lines))
      return creditNoteBusinessEvent(
        partOfShare ? { ...creditNote, vat_amount: vat, vat_amount_sek: vat } : creditNote,
        posting?.(),
      )
    },
    input,
  })
}

/**
 * Create the journal entry for kontantmetoden (cash method) when payment is
 * received: the lines of buildInvoiceCashLines, booked in the open period of
 * the payment date. Returns null when no open period covers it.
 *
 * With a matched bank row, the bank leg is what arrived on it
 * (invoiceCashBankSek) and a sub-krona gap goes to 3740; without one it is
 * the customer share, or what the invoice asks for (`options.paysStatedAmount`).
 * `overpaymentAccount` books an excess of a krona or more on that row,
 * `options.feeAccount` a payment provider's fee that left the row short of it
 * (buildInvoiceCashLines).
 *
 * `options.deferDeductionShare`: kontantmetoden's two steps for a ROT/RUT
 * or grön teknik invoice (buildInvoiceCashLines); only a kontantmetod
 * company passes true.
 *
 * `options.paysStatedAmount`: no bank row or payment sync says what arrived,
 * a person says that the invoice is paid (a kontantfaktura, or Markera som
 * betald without own rows). Where it answers yes the payment account takes the
 * "Att betala" the invoice prints and 3740 the öre; what an approver was shown
 * (`options.oreRoundingShown`) is booked without asking.
 *
 * `options.receivedSek`: the kronor that arrived without a bank row (debt
 * collection), booked on the bank leg as a matched row's are.
 *
 * Posting port (step 2f-2), as createInvoicePaymentJournalEntry: the
 * sale.payment_received event, with the moms the sale books at payment, is
 * recorded and linked to the draft only while POSTING_EVENTS is on.
 */
export async function createInvoiceCashEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice,
  paymentDate: string,
  entityType: EntityType,
  customerName: string | undefined,
  settlementAccountNumber: string,
  bankTransaction?: Pick<Transaction, 'id' | 'cash_account_id' | 'date' | 'amount' | 'currency'>,
  overpaymentAccount?: string,
  posting?: () => InvoicePaymentPostingContext,
  options: {
    deferDeductionShare?: boolean
    feeAccount?: string
    voucherSeries?: string
    paysStatedAmount?: () => Promise<boolean>
    oreRoundingShown?: boolean
    receivedSek?: number
  } = {},
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, paymentDate)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for payment date:', paymentDate)
    return null
  }

  const { description, lines } = buildInvoiceCashLines(
    invoice,
    entityType,
    customerName,
    settlementAccountNumber,
    options.receivedSek ?? invoiceCashBankSek(bankTransaction),
    overpaymentAccount,
    {
      ...options,
      oreRounding: options.paysStatedAmount
        ? await statedOreRoundingOf(supabase, companyId, invoice, options.oreRoundingShown, options.paysStatedAmount)
        : undefined,
    },
  )
  // Bokslutsmetoden's first step books only the moms of the customer's
  // share: the event states that, as an installment states its own.
  const twoSteps = !!options.deferDeductionShare && splitDeductionShare(invoice.items, invoice.currency) !== null

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: paymentDate,
    description,
    source_type: 'invoice_cash_payment',
    source_id: invoice.id,
    ...(bankTransaction ? { bank_booking_context: [bankBookingContext(bankTransaction, settlementAccountNumber)] } : {}),
    // A caller's series wins; otherwise the company's series for the source type.
    ...(options.voucherSeries ? { voucher_series: options.voucherSeries } : {}),
    lines,
  }

  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => {
      const vat = installmentOutputVat(input.lines)
      return invoicePaymentBusinessEvent(
        twoSteps ? { ...invoice, vat_amount: vat, vat_amount_sek: vat } : invoice,
        input,
        { paymentAccount: settlementAccountNumber, generated: true, bankLine: !!bankTransaction },
        posting?.(),
      )
    },
    input,
  })
}


/** What the door saw when it booked an installment, read by the posting port only while POSTING_EVENTS is on. */
export interface InvoiceCashInstallmentPosting {
  invoice: Pick<Invoice, 'id' | 'customer_id' | 'currency' | 'exchange_rate' | 'vat_treatment'>
  context?: InvoicePaymentPostingContext
}

/**
 * Book one pro-rata kontantmetoden installment: the lines
 * buildInvoiceCashPartialLines produced, booked as they are in the open
 * period of the payment date. The caller builds them first (and checks the
 * earlier installments with checkPriorCashRecognition), so what was checked
 * is what gets booked. Returns null when no open period covers the date.
 *
 * Posting port, as createInvoiceCashEntry: the engine gets the input
 * unchanged; while POSTING_EVENTS is on, the sale.payment_received event is
 * recorded and linked to the draft first. An installment states its own
 * share of the moms (installmentOutputVat), not the invoice's, and the
 * kronor that arrived on its one debit line, the payment leg.
 */
export async function createInvoiceCashPartialEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoiceId: string,
  installment: { description: string; lines: CreateJournalEntryLineInput[] },
  paymentDate: string,
  posting: () => InvoiceCashInstallmentPosting,
): Promise<JournalEntry | null> {
  const fiscalPeriodId = await fiscalPeriodForBooking(supabase, companyId, paymentDate)
  if (!fiscalPeriodId) {
    log.warn('No open fiscal period found for payment date:', paymentDate)
    return null
  }

  const input: CreateJournalEntryInput = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: paymentDate,
    description: installment.description,
    source_type: 'invoice_cash_payment',
    source_id: invoiceId,
    lines: installment.lines,
  }
  return postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () => {
      const seen = posting()
      const vat = installmentOutputVat(input.lines)
      const paymentAccount = input.lines.find((line) => (line.debit_amount ?? 0) > 0)?.account_number ?? null
      return invoicePaymentBusinessEvent(
        { ...seen.invoice, vat_amount: vat, vat_amount_sek: vat },
        input,
        { paymentAccount, generated: true, bankLine: false },
        seen.context,
      )
    },
    input,
  })
}

export type PriorCashRecognitionRefusal =
  /** A read failed: unknown is never "matches". */
  | 'prior_payments_unreadable'
  /**
   * The payment rows do not add up to paid_amount, one has no posted voucher,
   * or a rättelse changed the samlingsverifikat a deposit's installment is in.
   */
  | 'prior_payments_untraceable'
  /** The vouchers recognised other revenue or moms than the pro-rata rule. */
  | 'prior_payments_not_pro_rata'

export type PriorCashRecognitionResult =
  | { ok: true }
  | { ok: false; reason: PriorCashRecognitionRefusal; details?: Record<string, unknown> }

/**
 * What match_batch_allocate leaves on the payment row of an installment it
 * booked (invoice_payments.cash_installment, 20261229155351): the net credit
 * per account of this invoice's rows in the samlingsverifikat, and which
 * verifikat that was.
 */
interface CashInstallmentRecord {
  journal_entry_id: string
  net_credit: Record<string, number | string>
}

/**
 * Whether the ledger holds exactly what the earlier installments of a
 * never-booked kontantmetoden invoice should have recognised, before the next
 * installment books on top of them.
 *
 * The pro-rata builder computes an installment from paid_amount alone, which
 * is only right when every earlier payment was booked by the same rule. Some
 * were not: an import that set paid_amount without vouchers, a voucher linked
 * by hand, or a payment from before the whole-payment guard existed that
 * booked the whole invoice on its first installment. Booking the next
 * installment on top of those would count revenue and moms twice, or never.
 * So: the invoice's payment rows must add up to paid_amount, each must point
 * at a posted voucher, and together they must have recognised, per revenue
 * and moms account, exactly `recognisedBefore` (net credit).
 *
 * What a voucher recognised is read off its lines. Struck lines of an inline
 * rättelse are gone from the line table, so the sum is the voucher as it
 * stands. An installment a deposit paid (match_batch_allocate) is in a
 * samlingsverifikat that holds other invoices' sales on the same accounts:
 * there it is the record on the payment row, which says what was booked and
 * not what stands. So it counts only while the row still names the verifikat
 * it was written for (a corrected one takes the row over) and no rättelse has
 * changed the rows of that verifikat.
 */
export async function checkPriorCashRecognition(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  priorPaid: number,
  recognisedBefore: Record<string, number>,
): Promise<PriorCashRecognitionResult> {
  const { data: rows, error: rowsError } = await supabase
    .from('invoice_payments')
    .select('amount, journal_entry_id, cash_installment')
    .eq('company_id', companyId)
    .eq('invoice_id', invoiceId)
  if (rowsError) return { ok: false, reason: 'prior_payments_unreadable' }

  const paymentRows = (rows ?? []) as Array<{
    amount: number | string | null
    journal_entry_id: string | null
    cash_installment?: CashInstallmentRecord | null
  }>
  const rowTotal = sumOre(paymentRows.map((row) => Number(row.amount ?? 0)))
  if (!equalOre(rowTotal, priorPaid) || paymentRows.some((row) => !row.journal_entry_id)) {
    return {
      ok: false,
      reason: 'prior_payments_untraceable',
      details: { payment_rows_total: rowTotal, paid_amount: roundOre(priorPaid) },
    }
  }

  const entryIds = Array.from(new Set(paymentRows.map((row) => row.journal_entry_id as string)))
  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, status')
    .eq('company_id', companyId)
    .in('id', entryIds)
  if (entriesError) return { ok: false, reason: 'prior_payments_unreadable' }
  const postedIds = new Set(
    ((entries ?? []) as Array<{ id: string; status: string }>)
      .filter((entry) => entry.status === 'posted')
      .map((entry) => entry.id),
  )
  if (entryIds.some((id) => !postedIds.has(id))) {
    return { ok: false, reason: 'prior_payments_untraceable' }
  }

  const booked: Record<string, number> = {}
  const count = (account: string, netCredit: number) => {
    if (!(account in recognisedBefore)) return
    booked[account] = roundOre((booked[account] ?? 0) + netCredit)
  }

  // The installments of a deposit, by their record.
  const recorded = paymentRows.filter((row) => row.cash_installment)
  if (recorded.length > 0) {
    const recordedIds = Array.from(new Set(recorded.map((row) => row.journal_entry_id as string)))
    const { data: corrections, error: correctionsError } = await supabase
      .from('journal_entry_rattelse_log')
      .select('journal_entry_id')
      .eq('company_id', companyId)
      .eq('rattelse_type', 'lines')
      .in('journal_entry_id', recordedIds)
      .limit(1)
    if (correctionsError) return { ok: false, reason: 'prior_payments_unreadable' }
    const moved = recorded.find((row) => row.cash_installment!.journal_entry_id !== row.journal_entry_id)
    const corrected = moved?.journal_entry_id ?? (corrections as Array<{ journal_entry_id: string }> | null)?.[0]?.journal_entry_id
    if (corrected) {
      return { ok: false, reason: 'prior_payments_untraceable', details: { corrected_journal_entry_id: corrected } }
    }
    for (const row of recorded) {
      for (const [account, netCredit] of Object.entries(row.cash_installment!.net_credit ?? {})) count(account, Number(netCredit))
    }
  }

  // Every other payment has a voucher of its own.
  const ownIds = Array.from(new Set(paymentRows.filter((row) => !row.cash_installment).map((row) => row.journal_entry_id as string)))
  if (ownIds.length > 0) {
    const { data: lines, error: linesError } = await supabase
      .from('journal_entry_lines')
      .select('journal_entry_id, account_number, debit_amount, credit_amount')
      .in('journal_entry_id', ownIds)
    if (linesError) return { ok: false, reason: 'prior_payments_unreadable' }
    for (const line of (lines ?? []) as Array<{
      account_number: string
      debit_amount: number | string | null
      credit_amount: number | string | null
    }>) {
      count(line.account_number, Number(line.credit_amount ?? 0) - Number(line.debit_amount ?? 0))
    }
  }

  const mismatches = Object.entries(recognisedBefore)
    .filter(([account, expected]) => !equalOre(booked[account] ?? 0, expected))
    .map(([account, expected]) => ({ account, expected, booked: booked[account] ?? 0 }))
  if (mismatches.length > 0) {
    return { ok: false, reason: 'prior_payments_not_pro_rata', details: { accounts: mismatches } }
  }
  return { ok: true }
}
