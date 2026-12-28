'use client'

import { useEffect, useId, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusGlyph } from '@/components/ui/status-glyph'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { PaymentPreviewLinesCard, usePaymentPreviewEditor } from '@/components/bookkeeping/PaymentPreviewLinesCard'
import { RegistrationFirstCard, type RegistrationEntryPreview } from '@/components/supplier-invoices/RegistrationFirstCard'
import { formatCurrency, formatDate, cn, isValidExchangeRate } from '@/lib/utils'
import { ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { OtherPaymentQuestion } from './OtherPaymentQuestion'
import type { OtherPayment } from './other-payment'
import { isInvoiceBookingRateMissing, previewedFxGainSek } from './invoice-match-fx'
import {
  getInvoiceMatchTargetState,
  getSupplierInvoiceMatchTargetState,
} from '@/lib/bookkeeping/matchable-statuses'
import type { LineDimensions } from '@/components/bookkeeping/payment-line-dimensions'
import type { PaymentLinePayload, PaymentPreviewLine } from '@/components/bookkeeping/payment-preview-lines'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { ORE_ROUNDING_ACCOUNT, parseDecimalInput } from '@/lib/money'
import { PAYMENT_FEE_ACCOUNT } from '@/lib/bookkeeping/payment-fee'
import { BankHeldPaymentNotes, useBankHeldPaymentWarnings } from '@/components/payments/BankHeldPaymentNotes'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import { DOCUMENT_SPLIT_GRID, DocumentSplitDivider, useDocumentSplit } from '@/components/bookkeeping/DocumentSplit'
import { EyeIcon, EyeSlashIcon } from '@/components/icons'
import { supplierInvoiceMatchReading } from '@/lib/invoices/supplier-invoice-matching'
import { bankRowFacts } from '@/lib/transactions/match-facts'
import type { TransactionWithInvoice } from './transaction-types'

interface DuplicateCandidate {
  journal_entry_id: string
  voucher_label: string
  entry_date: string
  description: string | null
  /** The voucher leg's SEK debit: always kronor, never the bank line's own
   *  (possibly foreign) amount. Render with an explicit 'SEK'. */
  amount: number
  bank_account_number: string
  /** 'date_window_only' = the amount test never ran (no SEK value on the bank
   *  line); the copy must not claim an amount match for that shape. */
  reason: 'exact_amount_same_date' | 'exact_amount_within_window' | 'date_window_only'
  /** False when the amounts were never compared (mirrors
   *  lib/transactions/booking-duplicate-detection.ts). */
  amount_verified: boolean
}

// Cross-currency conversion info returned by the preview route. When
// `required` is true the dialog surfaces a Valutaomräkning section so the
// user sees the rate + invoice-currency-equivalent before approving. When
// the Riksbanken lookup fails the dialog shows a manual-rate input, and the
// preview asked again with the rate typed there answers source 'manual'.
type FxConversion =
  | { required: false }
  | {
      required: true
      source: 'riksbanken' | 'manual'
      tx_currency: string
      invoice_currency: string
      rate: number
      rate_date: string
      paid_in_invoice_currency: number
    }
  | { required: true; error: 'rate_unavailable'; tx_currency: string; invoice_currency: string }

interface MatchPreview {
  entry_type: 'clearing' | 'cash'
  lines: PaymentPreviewLine[]
  invoice_already_booked: boolean
  accounting_method: 'accrual' | 'cash'
  is_fully_paid: boolean
  fx_conversion?: FxConversion
  /** Supplier match only: SEK of a bank fee drawn on top of the invoice, booked on 6570. */
  bank_fee_sek?: number
  /** Supplier match only: the settled invoice's bag, given to a row the user adds. */
  document_dimensions?: LineDimensions
  /**
   * Supplier match only: an unbooked invoice of a company that books in a
   * separate step, the registration verifikat the match books first.
   */
  registration_entry?: RegistrationEntryPreview | null
  /**
   * Customer match only: a SEK payment a krona or more above what the invoice
   * still owes. `accounts` may take the excess; `account` is the one the
   * preview was asked for, null until the user picks one (then `lines` is
   * empty, since the route books the match only with an account named).
   */
  overpayment?: { excess: number; accounts: string[]; account: string | null } | null
  /**
   * Customer match only: a SEK payment a krona or more short of what the
   * invoice still owes, by less than a tenth: possibly a payment provider's
   * fee taken from its payout (crm#1364). `account` is the fee account the
   * preview was asked for, null until the user names it. `required`: the
   * payment cannot be booked as a partial instead (kontantmetoden, never
   * booked), so without the fee there are no rows.
   */
  payment_fee?: { fee: number; account: string | null; required: boolean } | null
}

export interface ConfirmOpts {
  force?: boolean
  expected_journal_entry_id?: string
  lines?: PaymentLinePayload[]
  // Manual SEK-per-invoice-currency override used when Riksbanken's rate
  // for the payment date isn't available; the dialog asks the user to type
  // the rate from their bank statement. Same field flows to the route.
  manual_exchange_rate?: number
  // Where a customer's excess goes and the excess the preview showed: the
  // route books exactly that or refuses (MATCH_OVERPAYMENT_CHANGED).
  overpayment_account?: string
  overpayment_amount?: number
  // The payment provider's fee the preview booked on 6570: the route books
  // exactly that or refuses (MATCH_PAYMENT_FEE_CHANGED).
  fee_account?: string
  fee_amount?: number
  // Supplier match only: reverse the row's own categorization (storno) and
  // book the payment instead. Sent only from the already-booked soft block.
  storno_existing?: boolean
  // Supplier match only: the payment the bank names on the row, from "Matcha ändå".
  expected_payment_order_id?: string
}

/** The choices a button of the dialog adds to the match; the rows and the rate are added as they stand. */
export type ConfirmChoice = Pick<
  ConfirmOpts,
  'force' | 'expected_journal_entry_id' | 'storno_existing' | 'expected_payment_order_id'
>

/**
 * The match was refused because the bank row is already booked
 * (MATCH_SI_TX_ALREADY_BOOKED, MATCH_INVOICE_TX_ALREADY_BOOKED): the verifikat
 * that books it, whether a supplier match may reverse the row's own
 * categorization, and the refusal's own sentence in the UI's language, which
 * says how the row opens again.
 */
export interface MatchAlreadyBooked {
  journalEntryId: string | null
  voucher: string | null
  stornoAllowed: boolean
  message: string
}

interface InvoiceMatchDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  transaction: TransactionWithInvoice | null
  isConfirming: boolean
  onConfirm: (opts?: ConfirmOpts) => void
  onLinkToExisting?: (journalEntryId: string) => void
  /**
   * The row pays a krona or more above what the invoice owes: offer to carry
   * the invoice into the batch allocation, for a payment of several invoices
   * (PH 192), instead of only the fee or overpayment this match books.
   */
  onSplitAcrossInvoices?: () => void
  /**
   * The invoice is the wrong one: search the open invoices for the right one,
   * or tick several (the invoice picker, then the batch allocation).
   */
  onPickAnother?: () => void
  /**
   * Supplier match only: the suggested invoice is not what the row paid.
   * Offered for the suggestion the row carries, never for an invoice the
   * person picked. Clears it, and it is not suggested for the row again.
   */
  onDismissSuggestion?: () => void
  isDismissing?: boolean
  /** Supplier match only: book the row on an account, with no invoice (the category picker). */
  onBookWithoutMatch?: () => void
  /** Set after the match was refused for a booked row: a soft block in place of the confirm. */
  alreadyBooked?: MatchAlreadyBooked | null
  /**
   * Set after the match was refused because the bank names another payment on
   * the row, with the choice it was refused for: "Matcha ändå" sends that
   * choice again with the answer.
   */
  otherPayment?: (OtherPayment & { choice: ConfirmChoice }) | null
}

/** The sentence for each pass of the supplier matcher (supplierInvoiceMatchReading). */
const MATCH_REASON_KEY: Record<NonNullable<ReturnType<typeof supplierInvoiceMatchReading>>, string> = {
  payment_reference: 'reason_payment_reference',
  amount_bankgiro: 'reason_amount_bankgiro',
  amount_date: 'reason_amount_date',
  fuzzy_name: 'reason_fuzzy_name',
}

/** An exchange rate keeps its decimals: it must not be rounded to the öre. */
function parseRate(s: string): number {
  return parseDecimalInput(s) ?? 0
}

/**
 * A choice of 2-5 options (Stil v3): a 28px chip on a hairline, the picked
 * one on the wash. Used as a radio (role="radio" + aria-checked).
 */
function choiceChipClass(selected: boolean): string {
  return cn(
    'inline-flex h-7 items-center rounded-md px-2.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40',
    selected
      ? 'bg-secondary text-strong'
      : 'text-muted-foreground shadow-[inset_0_0_0_0.5px_hsl(var(--line))] hover:bg-secondary/60 hover:text-foreground',
  )
}

/** A one-sentence state in the dialog body: the glyph, a title in the strong ink, then the details. */
function StateLine({
  tone,
  title,
  children,
}: {
  tone: 'warning' | 'info' | 'ok' | 'error'
  title?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="flex items-start gap-2 text-[13px] leading-5">
      <StatusGlyph tone={tone} size={16} className="mt-0.5" />
      <div className="min-w-0 flex-1 space-y-1">
        {title && <div className="font-medium text-strong">{title}</div>}
        {children && <div className="text-muted-foreground">{children}</div>}
      </div>
    </div>
  )
}

/**
 * A preview request that came back non-2xx. `code` is the structured error
 * code from the canonical envelope when the body carried one, `message` the
 * locale-resolved sentence. Both null for a transport failure (offline,
 * proxy error page), where the generic fallback copy is all we can honestly
 * say.
 */
interface PreviewFailure {
  code: string | null
  message: string | null
  /** The refusal came from booking the supplier invoice first. */
  registrationFirst?: boolean
}

export default function InvoiceMatchDialog({
  open,
  onOpenChange,
  transaction,
  isConfirming,
  onConfirm,
  onLinkToExisting,
  onSplitAcrossInvoices,
  onPickAnother,
  onDismissSuggestion,
  isDismissing = false,
  onBookWithoutMatch,
  alreadyBooked = null,
  otherPayment = null,
}: InvoiceMatchDialogProps) {
  const t = useTranslations('tx_invoice_match')
  const tCommon = useTranslations('common')
  const uiLocale = useLocale() === 'en' ? ('en' as const) : ('sv' as const)
  const isSupplierInvoice = !!transaction?.potential_supplier_invoice
  const isCustomerInvoice = !!transaction?.potential_invoice
  const transactionId = transaction?.id ?? null
  // The supplier invoice's own document beside the match, on request: the
  // person reads the invoice without leaving the dialog.
  const invoiceDocumentId = transaction?.potential_supplier_invoice?.document_id ?? null
  const [documentShown, setDocumentShown] = useState(false)
  const paneOpen = documentShown && !!invoiceDocumentId
  const documentSplit = useDocumentSplit()
  const paneId = useId()
  // What the bank says about the other party, and what the payment and the
  // invoice share (the matcher's own reading), beside the two columns.
  const bankFacts = transaction ? bankRowFacts(transaction) : null
  const matchReading =
    transaction && transaction.potential_supplier_invoice
      ? supplierInvoiceMatchReading(transaction, transaction.potential_supplier_invoice)
      : null

  // The suggestion pointer is written once at import time and never revisited,
  // so the invoice it names may since have been settled by a DIFFERENT
  // transaction. The read paths filter those out, but the row in hand can
  // still be stale (fetched before the other match, or settled in another
  // tab), so re-check here rather than trust the pointer.
  //
  // This is not an advisory guard: the match routes reject any target outside
  // their open-status CAS lists, so there is no "match anyway" that could
  // succeed. Distinguish a paid or zero-balance target from a different
  // non-open status so the blocking copy explains the actual problem.
  const targetMatchState = isSupplierInvoice
    ? getSupplierInvoiceMatchTargetState(transaction!.potential_supplier_invoice)
    : isCustomerInvoice
      ? getInvoiceMatchTargetState(transaction!.potential_invoice)
      : null
  const targetBlocked = targetMatchState !== null && targetMatchState !== 'matchable'

  const [candidate, setCandidate] = useState<DuplicateCandidate | null>(null)
  const [isCheckingDuplicate, setIsCheckingDuplicate] = useState(false)

  const invoiceId = transaction?.potential_invoice?.id ?? null
  const supplierInvoiceId = transaction?.potential_supplier_invoice?.id ?? null
  // A payment the bank holds for the supplier invoice (Betala via banken):
  // this row may be that payment, or another debit while a signed one still
  // goes out on its date. Said before the confirm, never a block; the
  // confirm only waits for the read (bankPayments.pending).
  const bankPayments = useBankHeldPaymentWarnings(
    open && isSupplierInvoice && supplierInvoiceId && !targetBlocked ? [supplierInvoiceId] : [],
    'bank_row',
  )
  const [preview, setPreview] = useState<MatchPreview | null>(null)
  const [previewFailure, setPreviewFailure] = useState<PreviewFailure | null>(null)
  // The "Bokföring" rows: read-only, or the user's edited grid (which then books).
  const editor = usePaymentPreviewEditor(preview?.lines, preview?.document_dimensions)
  const { stopEditing } = editor
  // Manual SEK-per-invoice-currency rate the user types when Riksbanken has
  // no rate for the payment date. Empty string = no override. The preview is
  // asked again with it, and the match books with the rate of the rows shown
  // (ConfirmOpts.manual_exchange_rate).
  const [manualRate, setManualRate] = useState<string>('')
  const parsedRate = parseRate(manualRate)
  const typedRate = isValidExchangeRate(parsedRate) ? parsedRate : null
  // Counts the times the person asked again for a rate that got no answer.
  const [askedAgain, setAskedAgain] = useState(0)
  // The account the user picked for a customer's excess of a krona or more.
  // Never preselected: nothing over the öre band is booked without the user
  // naming the account (DECISIONS 2026-10-03).
  const [overpaymentAccount, setOverpaymentAccount] = useState<string | null>(null)
  // A pick belongs to one transaction and invoice: never carry it to another,
  // where it would book that match's excess without the user choosing.
  // The fee account the user named for a payout short of the invoice: never
  // preselected either, since it settles the invoice in full.
  const [feeAccount, setFeeAccount] = useState<string | null>(null)
  // The user's edited rows belong to one match as well.
  useEffect(() => {
    setManualRate('')
    setOverpaymentAccount(null)
    setFeeAccount(null)
    stopEditing()
  }, [transactionId, invoiceId, stopEditing])
  // Rows edited for one account are not the next one's.
  useEffect(() => stopEditing(), [overpaymentAccount, feeAccount, stopEditing])

  useEffect(() => {
    if (!open || !transactionId || targetBlocked) {
      setPreview(null)
      setPreviewFailure(null)
      stopEditing()
      setManualRate('')
      setOverpaymentAccount(null)
      setFeeAccount(null)
      return
    }
    let cancelled = false
    const previewUrl = isCustomerInvoice && invoiceId
      ? `/api/transactions/${transactionId}/match-invoice/preview?invoice_id=${invoiceId}` +
        (overpaymentAccount ? `&overpayment_account=${overpaymentAccount}` : '') +
        (feeAccount ? `&fee_account=${feeAccount}` : '') +
        (typedRate !== null ? `&manual_exchange_rate=${typedRate}` : '')
      : isSupplierInvoice && supplierInvoiceId
        ? `/api/transactions/${transactionId}/match-supplier-invoice/preview?supplier_invoice_id=${supplierInvoiceId}`
        : null
    if (!previewUrl) {
      setPreview(null)
      setPreviewFailure(null)
      return
    }
    async function loadPreview() {
      setPreviewFailure(null)
      try {
        const res = await fetch(previewUrl!)
        if (!res.ok) {
          // The preview route builds its clearing lines with the same helper
          // the POST commits with, so it refuses in exactly the places the
          // commit would: a foreign invoice with no booking rate makes
          // buildInvoicePaymentClearingLines throw
          // MATCH_INVOICE_BOOKING_RATE_MISSING and this GET returns 400. Keep
          // the code and the Swedish sentence rather than collapsing every
          // failure into "could not preview, continue or cancel": that copy
          // invites an action the server has already decided to reject.
          let failure: PreviewFailure = { code: null, message: null }
          try {
            const body = (await res.json()) as {
              error?: { code?: unknown; details?: { registration_first?: unknown } }
            }
            if (body?.error && typeof body.error === 'object') {
              failure = {
                code: typeof body.error.code === 'string' ? body.error.code : null,
                message: getErrorMessage(body, { locale: uiLocale }),
                registrationFirst: body.error.details?.registration_first === true,
              }
            }
          } catch {
            // Non-JSON body (proxy/edge error page): generic copy is all we have.
          }
          if (!cancelled) setPreviewFailure(failure)
          return
        }
        const data = (await res.json()) as MatchPreview
        if (!cancelled) setPreview(data)
      } catch {
        if (!cancelled) setPreviewFailure({ code: null, message: null })
      }
    }
    // A rate is typed a digit at a time: ask once it rests.
    const resting = typedRate !== null ? setTimeout(loadPreview, 400) : undefined
    if (typedRate === null) loadPreview()
    return () => {
      cancelled = true
      clearTimeout(resting)
    }
  }, [
    open,
    transactionId,
    isCustomerInvoice,
    isSupplierInvoice,
    invoiceId,
    supplierInvoiceId,
    targetBlocked,
    uiLocale,
    overpaymentAccount,
    feeAccount,
    typedRate,
    askedAgain,
    stopEditing,
  ])

  useEffect(() => {
    // The supplier match runs the same guard (accounted#58), so the panel
    // shows for it too; it books anyway only by the force-bound button.
    if (
      !open ||
      !transactionId ||
      !(isSupplierInvoice || (isCustomerInvoice && onLinkToExisting)) ||
      targetBlocked
    ) {
      setCandidate(null)
      setIsCheckingDuplicate(false)
      return
    }
    let cancelled = false
    async function check() {
      setIsCheckingDuplicate(true)
      try {
        // The supplier match refuses in its own reading (accounted#58).
        const side = isSupplierInvoice ? '?side=supplier' : ''
        const res = await fetch(`/api/transactions/${transactionId}/duplicate-payment-check${side}`)
        if (!res.ok) return
        const data = (await res.json()) as { candidate: DuplicateCandidate | null }
        if (!cancelled) setCandidate(data.candidate ?? null)
      } catch {
        // Fail-open: hide the warning panel; the server still enforces the guard.
      } finally {
        if (!cancelled) setIsCheckingDuplicate(false)
      }
    }
    check()
    return () => {
      cancelled = true
    }
  }, [open, transactionId, isCustomerInvoice, isSupplierInvoice, onLinkToExisting, targetBlocked])

  // Cross-currency settlement whose invoice carries no booked exchange rate.
  // The kursvinst/kursförlust is then UNDEFINED, not zero: the SEK value the
  // receivable was posted at is unknown, so nothing on this screen can honestly
  // state what the FX result of the settlement is, and the booking path refuses
  // to invent one. Third state, distinct from "no FX at all" (a SEK invoice)
  // and from "FX with a real computed result". See ./invoice-match-fx.ts.
  const invoiceCurrency = transaction?.potential_invoice?.currency ?? null
  const invoiceRateMissing = isInvoiceBookingRateMissing({
    transactionCurrency: transaction?.currency,
    invoiceCurrency,
    invoiceExchangeRate: transaction?.potential_invoice?.exchange_rate,
    previewEntryType: preview?.entry_type ?? null,
    previewErrorCode: previewFailure?.code ?? null,
  })

  // The cross-currency settlement the preview computed: how much of the
  // invoice the payment covers in the invoice's own currency.
  const fxConversion = !targetBlocked ? preview?.fx_conversion : undefined
  const fxManualRate =
    fxConversion?.required && !('error' in fxConversion) && fxConversion.source === 'manual' ? fxConversion.rate : null
  // Riksbanken had no rate, so the person types it: until the preview has
  // answered for the rate that stands in the field there are no rows the
  // match would book, so none are shown and nothing can be confirmed.
  const rateByHand = !!fxConversion?.required && ('error' in fxConversion || fxManualRate !== null)
  const rateUnsettled = rateByHand && (fxManualRate === null || fxManualRate !== typedRate || !!previewFailure)

  const handleConfirm = (opts?: ConfirmChoice) => {
    // What the grid holds is what gets booked, each row's bag included.
    const linesPayload = preview ? editor.payload : undefined
    // The typed rate, as the preview made its rows with it. Same-currency
    // settlements and the auto-fetched cross-currency case have none.
    const manualRatePayload = fxManualRate !== null ? { manual_exchange_rate: fxManualRate } : {}
    // The account and the excess the preview booked them with.
    const placed = isCustomerInvoice ? preview?.overpayment : null
    const overpaymentPayload = placed?.account
      ? { overpayment_account: placed.account, overpayment_amount: placed.excess }
      : {}
    // The fee account and the fee the preview booked them with.
    const fee = isCustomerInvoice ? preview?.payment_fee : null
    const feePayload = fee?.account ? { fee_account: fee.account, fee_amount: fee.fee } : {}
    onConfirm({
      ...(opts ?? {}),
      ...(linesPayload ? { lines: linesPayload } : {}),
      ...manualRatePayload,
      ...overpaymentPayload,
      ...feePayload,
    })
  }

  // A customer overpayment whose account the user has not picked yet: the
  // preview has no rows and the route would refuse the match.
  const customerOverpayment = isCustomerInvoice ? (preview?.overpayment ?? null) : null
  const overpaymentUnplaced = !!customerOverpayment && !customerOverpayment.account
  // A payout short of the invoice by what could be the payment provider's
  // fee; unplaced while the match books nothing without it.
  const customerFee = isCustomerInvoice ? (preview?.payment_fee ?? null) : null
  const feeUnplaced = !!customerFee && customerFee.required && !customerFee.account
  // The excess or the fee books only once the preview shows the person's
  // choice: until it has answered, `preview` still holds the choice before it,
  // and that is the account a match would send. Holds for every button that
  // books, "Skapa ny verifikation ändå" included.
  const choiceUnsettled =
    (!!customerOverpayment &&
      (!customerOverpayment.account || customerOverpayment.account !== overpaymentAccount)) ||
    (!!customerFee && (feeUnplaced || (customerFee.account ?? null) !== feeAccount))

  const matchTitle = isSupplierInvoice ? t('title_supplier') : t('title_customer')

  // The amount comparison, against what the counterparty STILL OWES
  // (remaining_amount), not the original invoice.total: otherwise a 1 250 SEK
  // invoice with a prior 230 SEK partial would show "Differens: 250 kr" when a
  // 1 000 SEK top-up arrives, instead of the actual 20 kr shortfall. Both
  // directions read remaining_amount, so the invoice column can never
  // contradict the comparison under it.
  const txAbs = transaction ? Math.abs(transaction.amount) : 0
  const invRemaining = isSupplierInvoice
    ? (transaction!.potential_supplier_invoice!.remaining_amount ?? transaction!.potential_supplier_invoice!.total)
    : isCustomerInvoice
      ? (transaction!.potential_invoice!.remaining_amount ?? transaction!.potential_invoice!.total)
      : 0
  const invCurrency = isSupplierInvoice
    ? transaction!.potential_supplier_invoice!.currency
    : isCustomerInvoice
      ? transaction!.potential_invoice!.currency
      : null
  // Cross-currency "match" comparison is meaningless without an FX
  // conversion: the explicit different-currencies note replaces the numeric
  // check. The committed verifikat is built by
  // buildInvoicePaymentClearingLines, which posts the FX diff to 3960/7960 so
  // the books balance even when the on-screen numbers can't be compared.
  const sameCurrency = !!transaction && transaction.currency === invCurrency
  const diff = Math.abs(txAbs - invRemaining)
  const amountsMatch = sameCurrency && diff < 0.01
  // A sub-krona SEK difference is öresavrundning: the backend books it to
  // 3740 and settles the invoice in full instead of leaving it delbetald (see
  // ORE_ROUNDING_SETTLEMENT_MAX). SEK only: keep the 1 kr band in sync with
  // the server constant.
  const isOreRounding = sameCurrency && transaction?.currency === 'SEK' && diff >= 0.01 && diff < 1.0
  // Supplier row that paid more than the invoice (card or transfer fee on
  // top): the preview books the excess on 6570 and settles the invoice in
  // full, so this is not a difference to resolve.
  const bankFeeSek = isSupplierInvoice ? (preview?.bank_fee_sek ?? 0) : 0

  // The same excess is just as often a second invoice paid in the same
  // transfer: the batch is offered beside the fee or the overpayment.
  const showSplitLink =
    !!onSplitAcrossInvoices &&
    !targetBlocked &&
    (customerOverpayment
      ? true
      : !customerFee && sameCurrency && txAbs - invRemaining >= 1 && !amountsMatch && !isOreRounding)

  const fxRemainingAfter =
    fxConversion?.required && !('error' in fxConversion) && transaction?.potential_invoice
      ? Math.max(
          0,
          Math.round(
            ((transaction.potential_invoice.remaining_amount ?? transaction.potential_invoice.total) -
              fxConversion.paid_in_invoice_currency) *
              100,
          ) / 100,
        )
      : null

  // What the match does to the invoice, said in the footer only where the
  // body already states it: the amounts agree, öresavrundning, the supplier's
  // bank fee, the customer's chosen excess or fee account, a chosen partial,
  // the FX preview, a supplier payment short of the invoice. Anything else
  // (hand-edited rows, a customer short outside the fee band) stays neutral.
  const settlement: 'paid' | 'partial' | null = (() => {
    if (!transaction || targetBlocked || alreadyBooked || rateUnsettled || editor.isEdited) return null
    // The excess and the fee speak once the preview shows the user's choice.
    if (customerOverpayment) {
      return customerOverpayment.account && customerOverpayment.account === overpaymentAccount ? 'paid' : null
    }
    if (customerFee) {
      if ((customerFee.account ?? null) !== feeAccount) return null
      if (customerFee.account) return 'paid'
      return customerFee.required ? null : 'partial'
    }
    if (fxRemainingAfter !== null) return fxRemainingAfter <= 0 ? 'paid' : 'partial'
    if (!sameCurrency) return null
    if (amountsMatch || isOreRounding || bankFeeSek > 0) return 'paid'
    if (isSupplierInvoice && txAbs < invRemaining) return 'partial'
    return null
  })()
  // A choice still to make says so where the rows would be (the booking
  // section), so the footer stays quiet until there is an outcome to state.
  const consequence =
    targetBlocked || alreadyBooked || overpaymentUnplaced || feeUnplaced || rateUnsettled
      ? null
      : isSupplierInvoice && preview?.registration_entry
        ? t('consequence_registration_first')
        : settlement === 'paid'
          ? t('consequence_paid')
          : settlement === 'partial'
            ? t('consequence_partial')
            : t('consequence_book')

  // Only the suggestion the row itself carries can be turned down: an invoice
  // the person picked by hand is their own choice.
  const showDismiss =
    !!onDismissSuggestion &&
    !alreadyBooked &&
    !!supplierInvoiceId &&
    transaction?.potential_supplier_invoice_id === supplierInvoiceId

  const confirmDisabled =
    isConfirming ||
    isDismissing ||
    isCheckingDuplicate ||
    // What the bank holds for the invoice is said before the confirm.
    bankPayments.pending ||
    // A booked row: the plain match is refused again; the soft block's own
    // button is the only way on.
    !!alreadyBooked ||
    // The bank names another payment: only the question's own button goes on.
    !!otherPayment ||
    // Blocked target: the route rejects this unconditionally, so the button
    // has no reachable success path.
    targetBlocked ||
    // The user's rows, in the grid or kept after Klart, book only once valid.
    !editor.validation.isValid ||
    // Block confirm when the cross-currency lookup failed until the preview
    // shows the rows of the rate the user typed. Same-currency and auto-rate
    // paths pass through unaffected.
    rateUnsettled ||
    // Cross-currency invoice with no booked exchange rate: the FX result of
    // the settlement is uncomputable, so there is no honest entry to approve
    // and the POST would reject it with the same
    // MATCH_INVOICE_BOOKING_RATE_MISSING the preview already returned. A
    // hand-written entry is still allowed through: the user has then supplied
    // the numbers themselves rather than approving a fabricated preview.
    // (Edit mode requires a successful preview to enter, so today this only
    // relaxes the guard in the defense-in-depth branch of
    // isInvoiceBookingRateMissing.)
    (invoiceRateMissing && !(editor.isEdited && editor.validation.isValid)) ||
    choiceUnsettled

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* wide: the Redigera grid of the booking rows needs the 720px; with
          the invoice's document beside it, the document size. */}
      <DialogContent size={paneOpen ? 'document' : 'wide'}>
        <DialogHeader className={cn(invoiceDocumentId && 'flex-row items-start justify-between gap-3')}>
          <div className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle>{matchTitle}</DialogTitle>
            {/* The object as the context line; data-ph-mask: the bank text is user data. */}
            <DialogDescription data-ph-mask="">
              {transaction
                ? `${transaction.description} · ${formatDate(transaction.date)}`
                : targetBlocked
                  ? t('description_blocked')
                  : null}
            </DialogDescription>
          </div>
          {invoiceDocumentId && (
            // Beside the title, clear of the corner X; -my-1 keeps the header
            // at the title's height (as Ny verifikation's underlag button).
            <Button
              variant="ghost"
              className="-my-1 shrink-0"
              aria-expanded={paneOpen}
              aria-controls={paneId}
              onClick={() => setDocumentShown(!paneOpen)}
            >
              {paneOpen ? (
                <EyeSlashIcon className="h-4 w-4" aria-hidden="true" />
              ) : (
                <EyeIcon className="h-4 w-4" aria-hidden="true" />
              )}
              {paneOpen ? t('document_hide') : t('document_show')}
            </Button>
          )}
        </DialogHeader>

        {/* One tree whether or not the document shows, so opening it never
            remounts the match below (DocumentSplit, as in Ny verifikation). */}
        <div
          {...(paneOpen ? documentSplit.gridProps : {})}
          className={paneOpen ? cn('grid grid-cols-1 gap-6', DOCUMENT_SPLIT_GRID.lg) : 'contents'}
        >
        {paneOpen && invoiceDocumentId && (
          // Sticky on a wide screen while the match scrolls; above it on a narrow one.
          <div
            id={paneId}
            className="relative flex min-w-0 flex-col lg:sticky lg:top-0 lg:h-[min(72vh,calc(100dvh-15rem))] lg:self-start"
          >
            {/* The one object in the dialog: the raised surface. */}
            <DocumentViewerPane
              documentId={invoiceDocumentId}
              className="h-[45vh] rounded-lg bg-control shadow-raised lg:h-auto lg:min-h-0 lg:flex-1"
            />
            <DocumentSplitDivider split={documentSplit} from="lg" gap={6} />
          </div>
        )}
        {transaction && (isCustomerInvoice || isSupplierInvoice) && (
          <div className="min-w-0 space-y-5">
            {/* The row is already booked (accounted#58): matching it too would
                book the payment twice. A supplier match can reverse the row's
                own categorization here, by this explicit click; a customer
                match reverses nothing, so the verifikat opens from here. */}
            {!targetBlocked && alreadyBooked && (
              <div className="space-y-2">
                <StateLine tone="warning" title={t('already_booked_title')}>
                  {alreadyBooked.message}
                </StateLine>
                {alreadyBooked.voucher && alreadyBooked.stornoAllowed && (
                  <div className="pl-6">
                    <Button
                      variant="outline"
                      onClick={() => handleConfirm({ storno_existing: true })}
                      disabled={isConfirming || isDismissing || bankPayments.pending || !editor.validation.isValid}
                    >
                      {t('already_booked_storno_and_match', { label: alreadyBooked.voucher })}
                    </Button>
                  </div>
                )}
                {alreadyBooked.journalEntryId && alreadyBooked.voucher && !alreadyBooked.stornoAllowed && (
                  <div className="pl-6">
                    <Button variant="outline" asChild>
                      <a href={`/bookkeeping/${alreadyBooked.journalEntryId}`} target="_blank" rel="noopener noreferrer">
                        {t('already_booked_open_voucher', { label: alreadyBooked.voucher })}
                      </a>
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* The bank names another payment on the row: matched here, that
                payment's own invoice would stay open and could be paid again. */}
            {!targetBlocked && otherPayment && (
              <OtherPaymentQuestion
                payment={otherPayment}
                onMatchAnyway={() =>
                  handleConfirm({ ...otherPayment.choice, expected_payment_order_id: otherPayment.paymentOrderId })
                }
                disabled={isConfirming || isDismissing || bankPayments.pending || !editor.validation.isValid}
              />
            )}

            {/* Duplicate-payment warning, only when a candidate exists */}
            {!targetBlocked && candidate && (isCustomerInvoice || isSupplierInvoice) && (
              <div className="space-y-2">
                {/* candidate.amount is the voucher leg's SEK debit
                    (duplicate-payment-detection.ts), so it is formatted as
                    SEK regardless of the transaction's currency: an 11 500 kr
                    leg must never print as "11 500,00 EUR". The unverified
                    shape (date_window_only) uses copy that does NOT claim an
                    amount match: the amounts were never compared (the bank
                    line has no stored SEK value). */}
                <StateLine tone="warning" title={t('duplicate_title')}>
                  <p>
                    {candidate.reason === 'date_window_only' || candidate.amount_verified === false
                      ? t('duplicate_body_unverified', {
                          label: candidate.voucher_label,
                          amount: formatCurrency(candidate.amount, 'SEK'),
                          date: formatDate(candidate.entry_date),
                        })
                      : candidate.reason === 'exact_amount_same_date'
                        ? t('duplicate_body_same_date', {
                            label: candidate.voucher_label,
                            amount: formatCurrency(candidate.amount, 'SEK'),
                          })
                        : t('duplicate_body_window', {
                            label: candidate.voucher_label,
                            amount: formatCurrency(candidate.amount, 'SEK'),
                            date: formatDate(candidate.entry_date),
                          })}
                  </p>
                  {candidate.description && (
                    <p className="truncate text-[12px]" data-ph-mask="">
                      {candidate.description.length > 80
                        ? `${candidate.description.slice(0, 80).trimEnd()}…`
                        : candidate.description}
                    </p>
                  )}
                </StateLine>
                {/* Supplier side: linking the bank row alone would leave the
                    invoice open, so the way to use the verifikat is the
                    invoice's own "Koppla till verifikation". */}
                {isSupplierInvoice && (
                  <div className="space-y-1 pl-6">
                    <p className="text-[12px] text-muted-foreground">
                      {t('duplicate_supplier_hint', { label: candidate.voucher_label })}
                    </p>
                    <Button
                      variant="ghost"
                      onClick={() =>
                        handleConfirm({
                          force: true,
                          expected_journal_entry_id: candidate.journal_entry_id,
                        })
                      }
                      disabled={isConfirming || isDismissing || bankPayments.pending || !editor.validation.isValid}
                      className="-ml-2.5 text-muted-foreground"
                    >
                      {t('create_new_anyway')}
                    </Button>
                  </div>
                )}
                {isCustomerInvoice && onLinkToExisting && (
                  <div className="flex flex-wrap gap-2 pl-6">
                    <Button
                      variant="outline"
                      onClick={() => onLinkToExisting(candidate.journal_entry_id)}
                      disabled={isConfirming || isDismissing}
                    >
                      {t('link_to_existing', { label: candidate.voucher_label })}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() =>
                        handleConfirm({
                          force: true,
                          expected_journal_entry_id: candidate.journal_entry_id,
                        })
                      }
                      // Edited rows that do not balance are not sent: the server would book its own.
                      disabled={
                        isConfirming || isDismissing || rateUnsettled || choiceUnsettled || !editor.validation.isValid
                      }
                    >
                      {t('create_new_anyway')}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* A payment the bank holds for the supplier invoice: the way out
                (cancel it under Betalningar, or another row) before the
                confirm. */}
            <BankHeldPaymentNotes warnings={bankPayments.warnings} failed={bankPayments.failed} />

            {/* The bank row and the invoice it pays, side by side: the
                payment as the headline number, the invoice as one line. Both
                columns show what is still owed (remaining_amount), never the
                original total, so the invoice can never contradict the
                comparison under it. */}
            <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]" data-ph-mask="">
              <div className="min-w-0">
                <div className="text-[12px] font-medium leading-4 text-muted-foreground">{t('transaction_label')}</div>
                <div
                  className={cn(
                    'mt-1 font-display text-2xl tabular-nums',
                    transaction.amount > 0 ? 'text-success' : 'text-strong',
                  )}
                >
                  {transaction.amount > 0 ? '+' : ''}
                  {formatCurrency(transaction.amount, transaction.currency)}
                </div>
                {/* What the bank says about the other party, beside the
                    invoice's: the payee, the reference, the giro. */}
                {bankFacts?.counterparty && (
                  <div className="mt-0.5 truncate text-[13px] leading-5 text-foreground">{bankFacts.counterparty}</div>
                )}
                {(bankFacts?.reference || bankFacts?.account) && (
                  <div className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                    {[
                      bankFacts.reference ? t('bank_reference', { reference: bankFacts.reference }) : null,
                      bankFacts.account
                        ? t(transaction.amount < 0 ? 'bank_to_account' : 'bank_from_account', { account: bankFacts.account })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                )}
              </div>
              {isCustomerInvoice ? (
                <div className="min-w-0">
                  <div className="text-[12px] font-medium leading-4 text-muted-foreground">{t('invoice_label')}</div>
                  <div className="mt-1 truncate text-[15px] font-medium leading-7 text-strong">
                    {t('invoice_number', { number: invoiceNumberOf(transaction.potential_invoice!) ?? '' })}
                    {' · '}
                    {transaction.potential_invoice!.customer?.name || t('unknown_customer')}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                    {t('invoice_dated_due', {
                      date: formatDate(transaction.potential_invoice!.invoice_date),
                      due: formatDate(transaction.potential_invoice!.due_date),
                    })}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                    {t('invoice_remaining', {
                      amount: formatCurrency(invRemaining, transaction.potential_invoice!.currency),
                    })}
                  </div>
                </div>
              ) : (
                <div className="min-w-0">
                  <div className="text-[12px] font-medium leading-4 text-muted-foreground">{t('supplier_invoice_label')}</div>
                  <div className="mt-1 truncate text-[15px] font-medium leading-7 text-strong">
                    {t('invoice_number', { number: transaction.potential_supplier_invoice!.supplier_invoice_number ?? '' })}
                    {' · '}
                    {transaction.potential_supplier_invoice!.supplier?.name || t('unknown_supplier')}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                    {t('invoice_dated_due', {
                      date: formatDate(transaction.potential_supplier_invoice!.invoice_date),
                      due: formatDate(transaction.potential_supplier_invoice!.due_date),
                    })}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                    {[
                      t('invoice_remaining', {
                        amount: formatCurrency(invRemaining, transaction.potential_supplier_invoice!.currency),
                      }),
                      transaction.potential_supplier_invoice!.payment_reference
                        ? t('invoice_ocr', { reference: transaction.potential_supplier_invoice!.payment_reference })
                        : null,
                      transaction.potential_supplier_invoice!.arrival_number != null
                        ? t('invoice_arrival', { arrival: transaction.potential_supplier_invoice!.arrival_number })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
              )}
            </div>

            {/* Why this invoice: what the payment and the invoice share, in
                the matcher's own reading (reference first, then the giro, the
                credit period, the name). Nothing when nothing ties them. */}
            {!targetBlocked && matchReading && (
              <p className="text-[13px] leading-5 text-muted-foreground">{t(MATCH_REASON_KEY[matchReading])}</p>
            )}

            {/* The comparison, as one state line. A blocked target makes it
                meaningless: no outcome it describes is reachable. A customer
                overpayment or a payout short by a provider's fee asks where
                the difference goes instead of warning about it. */}
            {targetBlocked ? (
              <StateLine
                tone="warning"
                title={t(targetMatchState === 'settled' ? 'target_settled_title' : 'target_not_open_title')}
              >
                {t(targetMatchState === 'settled' ? 'target_settled_description' : 'target_not_open_description')}
              </StateLine>
            ) : customerOverpayment ? (
              <div className="space-y-2">
                <StateLine
                  tone="warning"
                  title={t('customer_overpayment_title', {
                    amount: formatCurrency(customerOverpayment.excess, 'SEK'),
                  })}
                >
                  {t('customer_overpayment_description')}
                </StateLine>
                <div
                  role="radiogroup"
                  aria-label={t('customer_overpayment_choose')}
                  className="flex flex-wrap gap-2 pl-6"
                >
                  {customerOverpayment.accounts.map((account) => {
                    const isRounding = account === ORE_ROUNDING_ACCOUNT
                    const selected = overpaymentAccount === account
                    return (
                      <button
                        key={account}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setOverpaymentAccount(account)}
                        disabled={isConfirming}
                        className={choiceChipClass(selected)}
                      >
                        {isRounding
                          ? t('customer_overpayment_account_3740')
                          : t('customer_overpayment_account_2420')}
                      </button>
                    )
                  })}
                </div>
                {/* The picked option's meaning under the chips; before a
                    pick, both are listed so the choice is informed. */}
                <div className="space-y-0.5 pl-6 text-[12px] leading-4 text-muted-foreground">
                  {customerOverpayment.accounts
                    .filter((account) => !overpaymentAccount || account === overpaymentAccount)
                    .map((account) => (
                      <p key={account}>
                        {account === ORE_ROUNDING_ACCOUNT
                          ? t('customer_overpayment_hint_3740')
                          : t('customer_overpayment_hint_2420')}
                      </p>
                    ))}
                </div>
              </div>
            ) : customerFee ? (
              <div className="space-y-2">
                <StateLine
                  tone="warning"
                  title={t('payment_fee_title', { amount: formatCurrency(customerFee.fee, 'SEK') })}
                >
                  <p>{t('payment_fee_description')}</p>
                  {customerFee.required && <p>{t('payment_fee_required_note')}</p>}
                </StateLine>
                <div role="radiogroup" aria-label={t('payment_fee_choose')} className="flex flex-wrap gap-2 pl-6">
                  {(customerFee.required ? [PAYMENT_FEE_ACCOUNT] : [null, PAYMENT_FEE_ACCOUNT]).map((account) => {
                    const selected = feeAccount === account
                    return (
                      <button
                        key={account ?? 'partial'}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setFeeAccount(account)}
                        disabled={isConfirming}
                        className={choiceChipClass(selected)}
                      >
                        {account ? t('payment_fee_option_fee') : t('payment_fee_option_partial')}
                      </button>
                    )
                  })}
                </div>
                {(!customerFee.required || feeAccount) && (
                  <p className="pl-6 text-[12px] leading-4 text-muted-foreground">
                    {feeAccount ? t('payment_fee_hint_fee') : t('payment_fee_hint_partial')}
                  </p>
                )}
              </div>
            ) : amountsMatch ? (
              <StateLine tone="ok" title={t('amounts_match')} />
            ) : isOreRounding ? (
              <StateLine tone="info">
                {t('ore_rounding_note', { amount: formatCurrency(diff, transaction.currency) })}
              </StateLine>
            ) : bankFeeSek > 0 ? (
              <StateLine tone="info">
                {t('bank_fee_note', { amount: formatCurrency(diff, transaction.currency) })}
              </StateLine>
            ) : (
              <StateLine tone="warning" title={t('amounts_differ')}>
                {sameCurrency ? (
                  <>
                    {t('amount_diff', { amount: formatCurrency(diff, transaction.currency) })}
                    {isSupplierInvoice && t(txAbs > invRemaining ? 'overpayment_note' : 'partial_payment_note')}
                  </>
                ) : (
                  t('different_currencies')
                )}
              </StateLine>
            )}

            {/* Third FX state: the invoice is in a foreign currency and no
                booking rate was ever stored, so the SEK value of the 1510
                receivable is unknown and the kursvinst/kursförlust on
                settlement is not a computable number.
                buildInvoicePaymentClearingLines refuses to build the verifikat
                (MATCH_INVOICE_BOOKING_RATE_MISSING) on both the preview GET and
                the commit POST, so there is nothing to approve: say that up
                front instead of showing a confident zero. Rendered on its own
                rather than inside the Valutaomräkning section below, because
                in this state the preview 400s and that section never renders. */}
            {!targetBlocked && invoiceRateMissing && (
              <StateLine tone="warning" title={t('fx_invoice_rate_missing_title')}>
                {t('fx_invoice_rate_missing_description', { invoiceCurrency: invoiceCurrency ?? '' })}
              </StateLine>
            )}

            {/* Riksbanken had no rate for the payment date: the user types the
                one from the bank statement, and the sections below follow it.
                The field stays, so the rate can be corrected. */}
            {rateByHand && fxConversion?.required && (
              <div className="space-y-3">
                <StateLine tone="warning" title={t('fx_rate_unavailable_title')}>
                  {t('fx_rate_unavailable_description', {
                    date: formatDate(transaction.date),
                    invoiceCurrency: fxConversion.invoice_currency,
                  })}
                </StateLine>
                <div className="max-w-[240px] space-y-1.5 pl-6">
                  <Label htmlFor="invoice-match-manual-rate">{t('fx_manual_rate_label')}</Label>
                  <Input
                    id="invoice-match-manual-rate"
                    inputMode="decimal"
                    value={manualRate}
                    onChange={(e) => {
                      // Rows edited at the old rate are not the new one's.
                      stopEditing()
                      setManualRate(e.target.value)
                    }}
                    placeholder={t('fx_manual_rate_placeholder')}
                    className="tabular-nums"
                  />
                </div>
              </div>
            )}

            {/* Valutaomräkning: only when the preview route flagged a
                cross-currency settlement (a SEK invoice paid in SEK has no FX
                effect). The Riksbanken rate, the invoice-currency equivalent
                of the payment and the invoice's state after it. */}
            {fxConversion?.required && !rateUnsettled && transaction.potential_invoice && (() => {
              const fx = fxConversion
              if ('error' in fx) return null

              const willBeFullyPaid = (fxRemainingAfter ?? 0) <= 0
              // The kursvinst/kursförlust note is READ OFF the previewed
              // verifikat (3960 credit = vinst, 7960 debit = förlust) instead
              // of recomputed from the invoice here: see previewedFxGainSek.
              const fxGain = previewedFxGainSek(preview?.lines ?? [])

              return (
                <div className="space-y-2">
                  <div className="text-[12px] font-medium leading-4 text-muted-foreground">{t('fx_title')}</div>
                  {fx.source === 'riksbanken' && (
                    <p className="text-[13px] text-muted-foreground">
                      {t('fx_rate_description', {
                        date: fx.rate_date,
                        invoiceCurrency: fx.invoice_currency,
                        rate: fx.rate.toFixed(4).replace('.', ','),
                      })}
                    </p>
                  )}
                  <dl className="grid grid-cols-2 border-t-hairline text-[13px]">
                    <div className="border-b-hairline py-2 pr-4">
                      <dt className="text-[12px] leading-4 text-muted-foreground">
                        {t('fx_paid_in_invoice_currency', { amount: '' }).replace(': ', '')}
                      </dt>
                      <dd className="mt-0.5 font-medium tabular-nums text-strong">
                        {formatCurrency(fx.paid_in_invoice_currency, fx.invoice_currency)}
                      </dd>
                    </div>
                    <div className="border-b-hairline py-2 text-right">
                      <dt className="text-[12px] leading-4 text-muted-foreground">
                        {t('fx_remaining_after', { amount: '' }).replace(': ', '')}
                      </dt>
                      <dd className="mt-0.5 font-medium tabular-nums text-strong">
                        {formatCurrency(fxRemainingAfter ?? 0, fx.invoice_currency)}
                      </dd>
                    </div>
                  </dl>
                  <p className="text-[12px] leading-4 text-muted-foreground">
                    {willBeFullyPaid ? t('fx_status_paid') : t('fx_status_partially_paid')}
                    {!invoiceRateMissing && Math.abs(fxGain) > 0.005 && (
                      <>
                        {' · '}
                        {fxGain > 0
                          ? t('fx_gain_note', { amount: formatCurrency(fxGain, 'SEK') })
                          : t('fx_loss_note', { amount: formatCurrency(Math.abs(fxGain), 'SEK') })}
                      </>
                    )}
                  </p>
                </div>
              )
            })()}

            {/* An unbooked supplier invoice is booked first: its
                registration verifikat, read-only, above the payment's rows. */}
            {!targetBlocked && isSupplierInvoice && preview?.registration_entry && (
              <RegistrationFirstCard entry={preview.registration_entry} />
            )}

            {/* Bookkeeping preview: editable. Read-only by default; the user
                clicks "Redigera" to switch the rows to inputs. Suppressed
                entirely when the invoice's missing booking rate is what
                blocked the preview: the state line above already owns that
                story, and an empty "Bokföring" section with a second phrasing
                of the same refusal reads as two separate problems. A choice
                still to make says so in the footer instead of here. */}
            {!targetBlocked && (preview || (previewFailure && !invoiceRateMissing)) && (
              <PaymentPreviewLinesCard
                editor={editor}
                lines={preview && !choiceUnsettled && !rateUnsettled ? preview.lines : null}
                canEdit={!!preview && !choiceUnsettled && !rateUnsettled}
                disabled={isConfirming}
              >
                {/* Prefer the route's own structured message (resolved
                    through getErrorMessage, so it follows the UI locale) over
                    the generic "continue or cancel" copy: when the server
                    named a reason the user can act on it, and "continue" is
                    often not actually available. */}
                {previewFailure && !preview && previewFailure.registrationFirst && (
                  <p className="text-[13px] text-muted-foreground">{t('registration_first_refused')}</p>
                )}
                {previewFailure && (!preview || rateUnsettled || choiceUnsettled) && (
                  <p className="text-[13px] text-muted-foreground">
                    {previewFailure.message ?? t(preview ? 'fx_manual_rate_failed' : 'booking_unavailable')}
                    {/* A choice may be the only one there is: it can be asked for again. */}
                    {preview && (choiceUnsettled || !previewFailure.message) && (
                      <>
                        {' '}
                        <button type="button" className={ATTN_ACTION_CLASS} onClick={() => setAskedAgain((n) => n + 1)}>
                          {tCommon('retry')}
                        </button>
                      </>
                    )}
                  </p>
                )}
                {rateUnsettled && !previewFailure && (
                  <p className="text-[13px] text-muted-foreground">{t('fx_manual_rate_first')}</p>
                )}
                {overpaymentUnplaced && !previewFailure && (
                  <p className="text-[13px] text-muted-foreground">{t('customer_overpayment_choose_first')}</p>
                )}
                {feeUnplaced && !previewFailure && (
                  <p className="text-[13px] text-muted-foreground">{t('payment_fee_choose_first')}</p>
                )}
              </PaymentPreviewLinesCard>
            )}

            {showSplitLink && (
              <button
                type="button"
                className={cn(QUIET_LINK_CLASS, 'block text-left')}
                onClick={onSplitAcrossInvoices}
                disabled={isConfirming || isDismissing}
              >
                {t('split_across_invoices')}
              </button>
            )}
            {/* The suggestion is the wrong invoice: search for the right one,
                or tick several (credit notes are not offered: a credit
                note is never left to pay). */}
            {onPickAnother && !alreadyBooked && (
              <button
                type="button"
                className={cn(QUIET_LINK_CLASS, 'block text-left')}
                onClick={onPickAnother}
                disabled={isConfirming || isDismissing}
              >
                {t('pick_another')}
              </button>
            )}
            {/* The row pays no registered invoice, or not this one: the two
                ways on that match nothing. */}
            {isSupplierInvoice && onBookWithoutMatch && !alreadyBooked && (
              <button
                type="button"
                className={cn(QUIET_LINK_CLASS, 'block text-left')}
                onClick={onBookWithoutMatch}
                disabled={isConfirming || isDismissing}
              >
                {t('book_without_match')}
              </button>
            )}
            {showDismiss && (
              <Button variant="outline" onClick={onDismissSuggestion} loading={isDismissing} disabled={isConfirming || isDismissing}>
                {t('dismiss_suggestion')}
              </Button>
            )}
          </div>
        )}
        </div>

        <DialogFooter>
          {consequence && <DialogConsequence>{consequence}</DialogConsequence>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isConfirming || isDismissing}>
            {t('cancel')}
          </Button>
          <Button onClick={() => handleConfirm()} loading={isConfirming} disabled={confirmDisabled}>
            {t('confirm_match')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
