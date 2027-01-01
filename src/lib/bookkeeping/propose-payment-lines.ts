/**
 * Pure function to compute proposed journal entry lines for an invoice payment.
 * Used by the PaymentBookingDialog to pre-fill the editable line grid.
 *
 * No DB or Supabase dependency: all inputs are plain data.
 */
import { isKronorCurrency, resolveSekAmount, resolveSekAmountOrNull } from './currency-utils'
import { equalOre, roundOre, ORE_TOLERANCE } from '@/lib/money'
import { invoiceNumberOf } from './invoice-number'
import { remainderToPay } from './invoice-open-amount'
import { InvoiceFxRateMissingError } from './invoice-accounts'
import { buildInvoiceCashLines, buildInvoiceDescription } from './invoice-lines'
import { statedSettlement } from './ledger-carried-sek'
import { bookedOreRounding, fxDifferenceLine, oreRoundingLine, oreSettlementResidual } from './ore-rounding'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'
import type { CompanySettings, CreateJournalEntryLineInput, EntityType, InvoiceItem, VatTreatment } from '@/types'

export interface ProposePaymentLinesInput {
  invoice: {
    id: string
    invoice_number: string | null
    /** The customer's number on a self-billed invoice, whose invoice_number is null. */
    external_invoice_number?: string | null
    /** The customer's name, for the payment line text as the other doors book it. */
    customer_name?: string | null
    total: number
    total_sek?: number | null
    subtotal: number
    subtotal_sek?: number | null
    vat_amount: number
    vat_amount_sek?: number | null
    currency: string
    exchange_rate?: number | null
    vat_treatment: VatTreatment
    /** #2906: goods delivered abroad preview on 3105 / 3108, as they book. */
    delivery_country?: string | null
    items?: InvoiceItem[]
    /** Per-invoice öresavrundning override; null = inherit the company setting. */
    ore_rounding?: boolean | null
    /** A received självfaktura is the buyer's document: it is paid as it stands, never rounded. */
    is_self_billed?: boolean | null
    /**
     * ROT/RUT-avdrag (fakturamodellen), invoice currency. The customer pays
     * total minus this; the rest is a receivable on Skatteverket (1513) that
     * was debited at issue (accrual) or is debited at payment (cash method).
     * The proposal must therefore never expect the deduction on the bank leg:
     * doing so is what made every ROT/RUT invoice fail the overpayment guard.
     */
    deduction_total?: number | null
    /**
     * The part of the deduction Skatteverket refused and that a
     * rot_rut_reclaim voucher moved back onto the customer (debit 1510).
     * When set, the invoice's remaining is a plain 1510 fordran again and the
     * remaining-aware proposal applies to it.
     */
    deduction_reclaimed_total?: number | null
    /**
     * Dimensions PR7: the invoice's default bag. The payment dialog always
     * submits its (editable) lines, so the preview IS the booked entry and
     * must carry the tag like the generator path does: stamped on every
     * clearing line; on the kontantmetoden entry each line carries the bag
     * buildInvoiceCashLines gives it (an item's own tag merged over this one).
     */
    default_dimensions?: Record<string, string> | null
    /**
     * Prior-payment state (#1717). When a partial payment exists the proposal
     * must clear what actually remains, not the full total: a full-total
     * proposal is rejected server-side with MATCH_AMOUNT_EXCEEDS_REMAINING,
     * which left invoices stuck in partially_paid with an öre remaining.
     * Absent or fully-unpaid values keep the proposal identical to before.
     */
    paid_amount?: number | null
    remaining_amount?: number | null
    /** The öre those payments hold (withPaymentOre): what is left to pay leaves them out. */
    payment_ore?: number | null
    /**
     * What 1510 carries (carriedSekOf): for a foreign invoice, and for a SEK
     * invoice whose issue verifikat booked the öresavrundning. The proposal
     * clears exactly that, so nothing is stranded on a paid invoice and the öre
     * are not booked twice.
     */
    carried_sek?: number | null
  }
  accountingMethod: 'accrual' | 'cash'
  entityType: EntityType
  /** The account the money landed on: the caller names it. */
  paymentAccount: string
  exchangeRateDifference?: number
  /**
   * company_settings.ore_rounding. Combined with the per-invoice override via
   * getDisplayTotal (SEK only, default-on) to decide whether the proposal
   * expects the customer to pay the rounded "Att betala" from the PDF: then
   * the bank leg is the rounded amount and 3740 carries the residual.
   */
  companyOreRounding?: boolean
}

function toFormAmount(n: number): string {
  const rounded = roundOre(n)
  return rounded === 0 ? '' : rounded.toString()
}

/**
 * Resolve the journal_entries.source_type used when booking an invoice payment.
 *
 * Mirrors the branching in app/api/invoices/[id]/mark-paid/route.ts: revenue is
 * only recognised at payment (kontantmetoden / invoice_cash_payment) when the
 * invoice has no prior issuance verifikat AND the company is on the cash method.
 * Otherwise the payment clears the receivable (invoice_paid).
 *
 * Shared so the dialog's voucher preview and the route's actual booking always
 * resolve the same series: they must not drift.
 */
export function resolveInvoicePaymentSourceType(opts: {
  invoiceAlreadyBooked: boolean
  accountingMethod: 'accrual' | 'cash'
}): 'invoice_cash_payment' | 'invoice_paid' {
  const useCashEntry = !opts.invoiceAlreadyBooked && opts.accountingMethod === 'cash'
  return useCashEntry ? 'invoice_cash_payment' : 'invoice_paid'
}

/**
 * Propose journal entry lines for an invoice payment.
 *
 * Accrual: Debit paymentAccount, Credit 1510, optional exchange rate diff.
 * Cash: the kontantmetoden entry of buildInvoiceCashLines (see proposeCashLines).
 */
export function proposePaymentLines(input: ProposePaymentLinesInput): FormLine[] {
  const { accountingMethod, entityType, exchangeRateDifference } = input
  const { paymentAccount } = input
  const invoice = input.invoice.is_self_billed ? { ...input.invoice, ore_rounding: false } : input.invoice
  const desc = buildInvoiceDescription('Betalning faktura', invoiceNumberOf(invoice))
  const company = input.companyOreRounding === undefined ? null : { ore_rounding: input.companyOreRounding }

  // #1717: an invoice with a prior partial payment gets a proposal that
  // clears the actual remaining, never the full total.
  const remainingAware = proposeRemainingAwareLines(invoice, accountingMethod, paymentAccount, desc, company)
  if (remainingAware) return withInvoiceDimensions(remainingAware, invoice)

  // Öresavrundning: when it applies (SEK, enabled, non-integer total) the
  // customer pays the rounded "Att betala" from the PDF, not the stored öre
  // total. Propose the bank leg at the rounded amount and let 3740 carry the
  // residual, so the default booking matches what actually hits the bank.
  // getDisplayTotal returns delta 0 whenever rounding does not apply.
  const roundingDelta = getDisplayTotal(
    { total: invoice.total, currency: invoice.currency, ore_rounding: invoice.ore_rounding },
    company,
  ).roundingDelta

  if (accountingMethod === 'cash') {
    return proposeCashLines(invoice, paymentAccount, entityType, company)
  }

  // 1513 is a kronor receivable, so the deduction converts with the invoice's
  // booking rate or not at all: same refusal as generateRotRutLines.
  const deductionSek = resolveDeductionSek(invoice)

  return withInvoiceDimensions(
    proposeAccrualLines(invoice, paymentAccount, desc, exchangeRateDifference, roundingDelta, deductionSek),
    invoice,
  )
}

/**
 * Remaining-aware proposal for an invoice with a prior partial payment
 * (#1717). Returns null whenever the legacy full-total proposal applies, so
 * fresh unpaid invoices keep a byte-identical proposal.
 *
 * Scope: SEK + accrual only.
 *   - Cash-method partial completion is refused server-side
 *     (cashPartialBlockReason: the generated cash entry always books the full
 *     invoice), so a remaining-based cash proposal would only book a rejected
 *     entry with a nicer preview.
 *   - A foreign-currency remaining needs a payment-day FX conversion this
 *     pure function does not carry; the dialog's FX path already handles it.
 *   - A ROT/RUT invoice stored before remaining_amount left the deduction out
 *     has Skatteverket's share in it. That share sits on 1513 and is settled
 *     by the ROT/RUT payout flow, not by clearing 1510 here. What the payments
 *     leave of the customer's own share is an ordinary fordran on 1510, and so
 *     is a deduction Skatteverket refused (deduction_reclaimed_total).
 *
 * Two shapes:
 *   - 0 < remaining < 1 kr (the stuck öresavrundning case): a bank-less
 *     write-off, Dr 3740 / Cr 1510, so one click closes the invoice. Polarity
 *     per buildInvoicePaymentClearingLines: the customer under-paid, so 3740
 *     takes the debit (öresavrundningsförlust).
 *   - remaining >= 1 kr: the bank takes what the invoice asks for
 *     (remainderToPay), 1510 gives up what it has of the invoice and 3740
 *     takes the öre between the two. 499,75 left of 999,75 that asked for
 *     1 000: Dr bank 500, Cr 1510 499,75, Cr 3740 0,25.
 */
function proposeRemainingAwareLines(
  invoice: ProposePaymentLinesInput['invoice'],
  accountingMethod: 'accrual' | 'cash',
  paymentAccount: string,
  desc: string,
  company: Pick<CompanySettings, 'ore_rounding'> | null,
): FormLine[] | null {
  if (accountingMethod !== 'accrual') return null
  if (invoice.currency !== 'SEK') return null
  const deduction = invoice.deduction_total ?? 0
  const reclaimed = invoice.deduction_reclaimed_total ?? 0

  // With a reclaimed deduction the customer's whole fordran is total minus
  // the deduction plus the refused share; "partial" is measured against
  // that, not the printed total.
  const total = roundOre(invoice.total - deduction + reclaimed)
  const leftByPayments = roundOre(total - (invoice.paid_amount ?? 0))
  const remaining = roundOre(invoice.remaining_amount ?? leftByPayments)
  const hasPartial = remaining > ORE_TOLERANCE && total - remaining > ORE_TOLERANCE
  if (!hasPartial) return null
  if (deduction > 0 && !(reclaimed > 0) && remaining - leftByPayments > ORE_TOLERANCE) return null

  // The issue verifikat booked the öresavrundning (carriedSekOf): 1510 gives
  // up what it carries, so the öre on that verifikat are not booked twice.
  const issueBookedOre = bookedOreRounding(remaining, invoice.carried_sek) !== 0
  const cleared = issueBookedOre ? roundOre(invoice.carried_sek!) : remaining

  // Nothing arrives at the bank, so the whole remaining is the residual; it
  // is öresavrundning only inside the shared band.
  const residual = issueBookedOre ? 0 : oreSettlementResidual(remaining, 0)
  if (residual !== 0) {
    return [
      toFormLine(oreRoundingLine(residual, 'customer')),
      {
        account_number: '1510',
        debit_amount: '',
        credit_amount: toFormAmount(remaining),
        line_description: desc,
      },
    ]
  }

  // Only öresavrundning goes on 3740: with more than that between what is
  // asked for and what 1510 has, the bank takes the remaining.
  const asked = remainderToPay({ ...invoice, remaining_amount: remaining }, company)
  const onlyOreApart = equalOre(cleared, asked) || oreSettlementResidual(cleared, asked) !== 0
  const bank = asked > 0 && onlyOreApart ? asked : remaining
  const ore = oreSettlementResidual(cleared, bank)
  return [
    {
      account_number: paymentAccount,
      debit_amount: toFormAmount(bank),
      credit_amount: '',
      line_description: desc,
    },
    {
      account_number: '1510',
      debit_amount: '',
      credit_amount: toFormAmount(cleared),
      line_description: desc,
    },
    ...(ore !== 0 ? [toFormLine(oreRoundingLine(ore, 'customer'))] : []),
  ]
}

/**
 * Dimensions PR7: re-propagate the invoice default onto every proposed leg
 * (matches createInvoicePaymentJournalEntry/createInvoiceCashEntry).
 */
function withInvoiceDimensions(
  lines: FormLine[],
  invoice: ProposePaymentLinesInput['invoice'],
): FormLine[] {
  const bag = invoice.default_dimensions
  if (bag && Object.keys(bag).length > 0) {
    return lines.map((line) => ({ ...line, dimensions: { ...bag } }))
  }
  return lines
}

function resolveDeductionSek(invoice: ProposePaymentLinesInput['invoice']): number {
  const deduction = invoice.deduction_total ?? 0
  if (deduction <= 0) return 0
  const sek = resolveSekAmountOrNull(deduction, null, invoice.currency, invoice.exchange_rate)
  if (sek === null) throw new InvoiceFxRateMissingError(invoice.currency)
  return roundOre(sek)
}

/** A built verifikat line as an editable dialog row, its bag kept. */
function toFormLine(line: CreateJournalEntryLineInput): FormLine {
  return {
    account_number: line.account_number,
    debit_amount: toFormAmount(line.debit_amount),
    credit_amount: toFormAmount(line.credit_amount),
    line_description: line.line_description ?? '',
    ...(line.dimensions && Object.keys(line.dimensions).length > 0
      ? { dimensions: { ...line.dimensions } }
      : {}),
  }
}

function proposeAccrualLines(
  invoice: ProposePaymentLinesInput['invoice'],
  paymentAccount: string,
  desc: string,
  exchangeRateDifference?: number,
  roundingDelta = 0,
  deductionSek = 0
): FormLine[] {
  // The customer's share only: 1510 was debited total minus the ROT/RUT
  // deduction at issue (1513 took the rest), so that is what the payment clears.
  const sekAtRate = roundOre(
    resolveSekAmount(invoice.total, invoice.total_sek, invoice.currency, invoice.exchange_rate) - deductionSek,
  )
  const bookedSekAmount = invoice.carried_sek ?? sekAtRate
  const lines: FormLine[] = []

  if (exchangeRateDifference && exchangeRateDifference !== 0) {
    const { bankSek, gainSek } = statedSettlement({
      cleared: bookedSekAmount,
      sekAtRate,
      difference: exchangeRateDifference,
    })

    lines.push({
      account_number: paymentAccount,
      debit_amount: toFormAmount(bankSek),
      credit_amount: '',
      line_description: desc,
    })

    lines.push({
      account_number: '1510',
      debit_amount: '',
      credit_amount: toFormAmount(bookedSekAmount),
      line_description: desc,
    })

    if (gainSek !== 0) lines.push(toFormLine(fxDifferenceLine(gainSek)))
  } else {
    const amount = roundOre(bookedSekAmount)
    // The customer pays "Att betala": the total plus the öresavrundning. On a
    // SEK invoice whose issue verifikat booked that rounding, 1510 carries it
    // already (carried_sek), so the residual below is 0 and 3740 is not
    // booked twice. A foreign invoice has no rounding: the bank takes what
    // 1510 carries.
    const bank = isKronorCurrency(invoice.currency) ? roundOre(sekAtRate + roundingDelta) : roundOre(amount + roundingDelta)
    lines.push({
      account_number: paymentAccount,
      debit_amount: toFormAmount(bank),
      credit_amount: '',
      line_description: desc,
    })
    lines.push({
      account_number: '1510',
      debit_amount: '',
      credit_amount: toFormAmount(amount),
      line_description: desc,
    })
    const residual = oreSettlementResidual(amount, bank)
    if (residual !== 0) {
      lines.push(toFormLine(oreRoundingLine(residual, 'customer')))
    }
  }

  return lines
}

/**
 * The kontantmetoden proposal. PaymentBookingDialog submits these lines
 * verbatim, so they come from buildInvoiceCashLines, the builder
 * createInvoiceCashEntry books on every other door (bank match, v1, MCP).
 * This used to be a hand-kept copy that had drifted from it: it credited the
 * VAT rate's default account where an invoice line named its own (an artikel
 * or line override on 3041, say, was proposed and booked on 3001), and split
 * neither per-item dimension bags nor per-item 1513 lines. A foreign invoice
 * with no rate makes the builder refuse (InvoiceFxRateMissingError) instead
 * of relabelling the foreign numbers as kronor; the dialog shows it as a toast.
 *
 * Öresavrundning: the customer pays the rounded "Att betala", so 1930 takes it
 * and 3740 the residual (options.oreRounding).
 */
function proposeCashLines(
  invoice: ProposePaymentLinesInput['invoice'],
  paymentAccount: string,
  entityType: EntityType,
  company: Pick<CompanySettings, 'ore_rounding'> | null,
): FormLine[] {
  // Kontantmetoden only reaches here: a ROT/RUT invoice books its first step.
  return buildInvoiceCashLines(
    invoice, entityType, invoice.customer_name ?? undefined, paymentAccount, undefined, undefined,
    { deferDeductionShare: true, oreRounding: { company } },
  ).lines.map(toFormLine)
}
