'use client'

import { isOwedInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import { useState, useEffect, useRef, use } from 'react'
import { useCompanySettings, useFiscalPeriods, useVatRegistrations } from '@/lib/reference-data/hooks'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { isCreditableInvoiceStatus } from '@/lib/bookkeeping/creditable-statuses'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { RecordHeader } from '@/components/ui/record-header'
import { PageHeaderOverflowItems } from '@/components/ui/page-header-actions'
import { DocumentPreview } from '@/components/bookkeeping/DocumentPreview'
import { DetailSection, DefRow, DefEmpty } from '@/components/ui/detail-section'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast } from '@/components/common/outcome-toast'
import { formatCurrency, formatDate, formatDateTime, cn, formatRowAmount } from '@/lib/utils'
import { invoiceAwaitsBooking } from '@/lib/invoices/awaits-booking'
import { getVatTreatmentLabel } from '@/lib/invoices/vat-rules'
import { registrationSalePurposeOf } from '@/lib/invoices/registration-vat-rules'
import { useVatPurposeLabel } from '@/components/settings/use-vat-purpose-label'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { invoiceDisplayNumber, isTextLikeLine } from '@/lib/invoices/display'
import { getDisplayTotal, getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { workTypeLabel } from '@/lib/bookkeeping/rot-rut-rules'
import type { ShownDeductionBuyer } from '@/lib/invoices/deduction-buyers-stored'
import { buildDetailVatRows } from '@/lib/invoices/detail-vat-rows'
import { emailDeliveryAttention } from '@/lib/invoices/email-delivery-attention'
import { isEditableInvoiceDraft } from '@/lib/invoices/is-editable-draft'
import { invoiceBookVoucherPreviewUrl } from '@/lib/invoices/book-voucher-preview'
import { countTextRowsLeftOutOfPeppol } from '@/lib/invoices/peppol-lines'
import { buyerPeppolRecipientLabel } from '@/lib/invoices/peppol-recipient-label'
import { peppolDeliveryAttention } from '@/lib/invoices/peppol-attention'
import {
  continueInvoiceSeries,
  readNextNumberPreview,
  type SeriesContinuation,
} from '@/lib/invoices/next-number-preview'
import { creditNoteNeedsJournalEntry } from '@/lib/bookkeeping/booking-mode'
import { creditsCoverInvoice, remainderToPay, settledByCredits, type OriginalAfterCredits } from '@/lib/bookkeeping/invoice-open-amount'
import { getCreditNoteSendMode } from '@/lib/invoices/credit-note-send-mode'
import { canCopyInvoice } from '@/lib/invoices/copy-invoice'
import { canCopyInvoiceToCustomers } from '@/lib/invoices/copy-to-customers-rules'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { readCreditNoteCreditUsed } from '@/lib/invoices/credit-note-credit-used'
import {
  creditNoteRefundedAmount,
  refundLedgerAmount,
  earlierCreditNotes,
  planCreditNoteRefund,
  type RefundPlanOriginal,
} from '@/lib/invoices/credit-note-refund-plan'
import { isRegisteredFromBooks } from '@/lib/bookkeeping/registered-from-books'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  classifyPaymentHistoryGap,
  fetchInvoicePaymentVouchers,
  type PaymentVoucherRef,
} from '@/lib/invoices/payment-history-gap'
import { effectiveQuoteStatus, isQuoteExpired, quoteAwaitsSending } from '@/lib/invoices/quote-status'
import {
  draftDownloadDecision,
  type DraftDownloadDecision,
} from '@/lib/invoices/draft-download-decision'
import type { QuoteStatus } from '@/types'
import {
  deliveryHistoryEmptyState,
  invoiceDocumentCaveat,
  invoiceRerenderUrl,
  paymentConfirmationPdfSource,
  resolveInvoicePdfSource,
  type InvoicePdfRerenderReason,
  type InvoicePdfSource,
} from '@/lib/invoices/invoice-pdf-source'
import { readCreditNoteBookedOre } from '@/lib/invoices/credit-note-booked-ore'
import { fetchPaymentOre, paidByCustomer, statesPaid } from '@/lib/invoices/paid-by-customer'
import { fixedInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'
import { isPaymentConfirmationEligible } from '@/lib/invoices/payment-confirmation'
import { invoiceCopyEmail } from '@/lib/invoices/resend-eligibility'
import { isUnconfirmedSend } from '@/lib/invoices/unconfirmed-send'
import { hasOwnInvoicePdf } from '@/lib/invoices/own-invoice-pdf'
import { downloadFile, RENDERED_DOWNLOAD_TIMEOUT_MS } from '@/lib/browser/download-file'
import { hasRequiredInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { InvoicePaymentDetailsPanel } from '@/components/invoices/InvoicePaymentDetailsPanel'
import { failureDescription } from '@/lib/browser/action-failure'
import {
  ArrowDownTrayIcon,
  ArrowTopRightOnSquareIcon,
  ArrowUturnLeftIcon,
  BanknotesIcon,
  BellAlertIcon,
  CalendarDaysIcon,
  CheckCircleIcon,
  ClipboardDocumentListIcon,
  DocumentCheckIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  EnvelopeIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  PencilIcon,
  ScaleIcon,
  SpinnerIcon,
  Square2StackIcon,
  UsersIcon,
  TrashIcon,
  XCircleIcon,
} from '@/components/icons'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useIsInvoicer } from '@/lib/hooks/use-is-invoicer'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import PaymentBookingDialog from '@/components/invoices/PaymentBookingDialog'
import SendInvoiceDialog from '@/components/invoices/SendInvoiceDialog'
import { InvoiceAttachmentsSection } from '@/components/invoices/InvoiceAttachmentsSection'
import { InvoiceUnderlagSection } from '@/components/invoices/InvoiceUnderlagSection'
import { selfBilledDocumentVoucherId } from '@/lib/invoices/self-billed-document'
import { InvoiceDueDate } from '@/components/invoices/InvoiceDueDate'
import { offersInvoiceAttachments } from '@/lib/invoices/invoice-attachment-limits'
import QuotePartDialog from '@/components/invoices/QuotePartDialog'
import { quoteInvoicingProgress } from '@/lib/invoices/quote-partial-invoice'
import { VatTreatmentNotice } from '@/components/invoices/VatTreatmentNotice'
import {
  InvoiceDeliveryHistory,
  type InvoiceDeliveryView,
} from '@/components/invoices/InvoiceDeliveryHistory'
import { WithCorrection } from '@/components/bookkeeping/WithCorrection'
import { DocumentViewButton } from '@/components/bookkeeping/DocumentViewButton'
import { AccrualLineInfo, useInvoiceAccrualSchedules } from '@/components/bookkeeping/AccrualLineInfo'
import { DetailPager } from '@/components/common/DetailPager'
import { listContextKey } from '@/lib/navigation/list-context'
import { useListReturnHref } from '@/lib/hooks/use-detail-pager'
import { clickKeepsLastRead, keepsLastRead } from '@/lib/lists/last-read'
import { INVOICE_LIST_PATHS, INVOICE_RECORD_BASE, invoiceListLastRead } from '@/lib/invoices/invoice-list-last-read'
import { invoicePageDoors } from '@/lib/invoices/invoice-page-doors'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { Invoice, InvoiceItem, InvoiceStatus, InvoiceReminder, InvoiceDocumentType } from '@/types'
import type { InvoiceWithRelations } from '@/components/invoices/types'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { openDeferredTab } from '@/lib/browser/deferred-tab'
import { useBranding } from '@/lib/branding/brand-context'
import { getCountryName } from '@/lib/vat/country-codes'
import { REMINDERS_SENDING_ENABLED, remindersActiveFor } from '@/lib/invoices/reminders-enabled'
import { useInvoiceReminderLadder } from '@/components/reminders/use-invoice-reminder-ladder'
import { DetailPageSkeleton } from '@/components/common/DetailPageSkeleton'
import { CollectionCaseCard } from '@/components/collections/CollectionCaseCard'
import { SendToCollectionDialog } from '@/components/collections/SendToCollectionDialog'
import { OverdueCollectionBanner } from '@/components/collections/OverdueCollectionBanner'
import { usePendingCollectionsRun } from '@/components/collections/collections-run-client'
import { batchItemFor } from '@/lib/collections/overdue-banner'
import { casePlacement } from '@/lib/collections/case-card'
import { CustomerLossDialog } from '@/components/customer-loss/CustomerLossDialog'
import { CustomerLossNote } from '@/components/customer-loss/CustomerLossNote'
import { RecoveredLossDialog } from '@/components/customer-loss/RecoveredLossDialog'
import { useCustomerLoss } from '@/components/customer-loss/use-customer-loss'
import { useCaseWords, useInvoiceCollection } from '@/components/collections/case-client'
import { remindersAside, showSendToCollection } from '@/lib/collections/invoice-entry'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { isInvoiceOverdue, isInvoiceOwed } from '@/lib/invoices/overdue'
import { newEditorHref } from '@/lib/invoices/editor/new-editor-params'
import { CHANNEL_BLOCK_KEYS, isMailboxChannel, type EditorChannel } from '@/lib/invoices/editor/channel'
import { DRAFT_SEND_SURFACE, draftChannelContext, resolveDraftSendFace } from '@/lib/invoices/draft-send-mode'
import { checkedPeppolRefusal, peppolRefusalForInvoice, type PeppolRefusalState } from '@/components/invoices/peppol-refusal-state'
import { preIssueRefusalText, savedDraftPreIssueRefusal } from '@/lib/invoices/editor/pre-issue-refusal'
import { SplitButton, type SplitButtonOption } from '@/components/ui/split-button'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { invoiceRowStatus, invoiceStatusDisplay } from '@/lib/invoices/status-display'
import type { StatusChip } from '@/lib/status-display'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'
import { UsageLimitDialog } from '@/components/settings/UsageLimitDialog'
import type { UsageKind } from '@/lib/usage/kinds'
import type { DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import { postalPlaceLine } from '@/lib/invoices/postal-address'
import {
  EMPTY_INVOICE_MAILBOX_VIEW,
  mailboxSendActions,
  parseInvoiceMailboxView,
  type InvoiceMailboxView,
  type MailboxSendBlock,
} from '@/lib/invoices/digital-mailbox-view'
import { roundOre, sumOre } from '@/lib/money'

// "Skicka påminnelse" opens on a click: loaded then, not with the invoice.
const SendReminderDialog = dynamic(() => import('@/components/reminders/SendReminderDialog').then((m) => m.SendReminderDialog))
// Dialogs few invoices open: loaded when the invoice can, or on the click, not with every invoice.
const RefundCreditNoteDialog = dynamic(() => import('@/components/invoices/RefundCreditNoteDialog'), { ssr: false })
const UncreditInvoiceDialog = dynamic(() => import('@/components/invoices/UncreditInvoiceDialog'), { ssr: false })
const LinkBookedVoucherDialog = dynamic(() => import('@/components/invoices/LinkBookedVoucherDialog').then((m) => m.LinkBookedVoucherDialog), { ssr: false })
const CopyInvoiceToCustomersDialog = dynamic(() => import('@/components/invoices/CopyInvoiceToCustomersDialog').then((m) => m.CopyInvoiceToCustomersDialog), { ssr: false })

/** Minimized Peppol delivery projection from GET /api/invoices/[id]/peppol/deliveries. */
interface PeppolDeliveryView {
  id: string
  recipient_scheme: string
  recipient_identifier: string
  status: string
  status_at: string
  status_detail: string | null
  provider_submission_id: string | null
  /** When the access point was handed the document; null while only staged. */
  submitted_at: string | null
}
const PEPPOL_STATUS_KEYS = new Set([
  'staged', 'recipient_verified', 'submitting', 'retryable_failure', 'submission_accepted',
  'transport_succeeded', 'recipient_acknowledged', 'business_accepted', 'business_rejected',
  'no_route', 'failed',
])
const PEPPOL_SENDABLE_STATUSES = new Set<InvoiceStatus>(['draft', 'sent', 'overdue'])

// Why a "Skicka till Kivra/Billo" item is disabled, as invoice_detail keys.
const MAILBOX_BLOCK_KEYS: Record<MailboxSendBlock, string> = {
  recipient_unidentified: 'mailbox_block_recipient_unidentified',
  currency: 'mailbox_block_currency',
}

// The reminder history card's columns. Never '*': action_token is the
// customer's bearer link, withheld from end-user roles by a column grant, so
// a '*' select from the browser is refused outright.
const REMINDER_HISTORY_COLUMNS = 'id, reminder_level, sent_at, email_to, response_type, response_note'
// Sent reminders only (the query filters on sent_at): a reserved or failed
// row of the sender never reached the customer.
type ReminderHistoryRow = Pick<
  InvoiceReminder,
  'id' | 'reminder_level' | 'email_to' | 'response_type' | 'response_note'
> & { sent_at: string }

// How long the preview waits for the PDF route to say whether it will render
// before giving up and closing the placeholder tab. Generous: a cold
// serverless start plus the invoice and settings reads, not the render itself.
const PDF_PROBE_TIMEOUT_MS = 20_000

// How long the Peppol send dialog's dry run may take before Send stops
// waiting for it: an unreachable check never holds Send.
const PEPPOL_CHECK_TIMEOUT_MS = 15_000

// Whether a Peppol send's answer refuses the invoice as it stands (a BIS rule,
// a gate), so Send stays off. A usage cap, a sign-in, a rate limit or a server
// error do not: the send itself answers those.
function peppolSendRefused(status: number, code: string | undefined): boolean {
  return status >= 400 && status < 500
    && status !== 401 && status !== 429
    && code !== 'USAGE_LIMIT_REACHED'
}

// Why the downloaded file is not the invoice the customer received. One key
// per reason: "no archived copy exists" and "the archive could not be reached"
// are different facts and must not be told as the same story.
const RERENDER_CAVEAT_KEYS: Record<
  Exclude<InvoicePdfRerenderReason, 'not_sent_yet'>,
  string
> = {
  sent_outside_accounted: 'pdf_rerender_reason_sent_outside',
  no_archived_copy: 'pdf_rerender_reason_no_archive',
  archive_unreachable: 'pdf_rerender_reason_archive_unreachable',
  payment_confirmation: 'pdf_rerender_reason_payment_confirmation',
}

// A line is periodiserad when both period dates are set: the revenue was
// parked on the 29xx interim account and dissolves monthly via accrual_schedules.
const itemHasAccrual = (item: InvoiceItem): boolean =>
  !!(item.accrual_period_start && item.accrual_period_end)


// In-row text actions inside DefRow values: always underlined so they read as
// actions next to plain values, the hairline underline darkening on hover.
const ROW_ACTION_CLASS =
  'underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:decoration-foreground disabled:opacity-50'

/**
 * The file the customer received, in the page as the file itself (V7: an
 * external document is shown, never redrawn), with the way to open it in a
 * tab of its own under it.
 */
function InvoiceSentDocument({ url, label, openLabel }: { url: string; label: string; openLabel: string }) {
  const openLink = (
    <a href={url} target="_blank" rel="noopener noreferrer" className="text-[13px] text-muted-foreground underline underline-offset-[3px] hover:text-foreground">
      {openLabel}
    </a>
  )
  return (
    <div className="overflow-hidden rounded-lg bg-control shadow-raised">
      <DocumentPreview
        src={`${url}#toolbar=0&navpanes=0&view=FitH`}
        kind="pdf"
        label={label}
        fallback={<div className="p-4">{openLink}</div>}
        className="block h-[70vh] min-h-[420px] w-full border-0 bg-white"
      />
      <div className="flex items-center justify-end border-t-hairline px-3 py-2">{openLink}</div>
    </div>
  )
}

/** The code of a route's refusal envelope ({ error: { code } }), if it has one. */
function refusalCode(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' ? code : null
}

const PAYMENT_DETAILS_PANEL_ID = 'invoice-payment-details'

export default function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { canWrite } = useCanWrite()
  const { company, isSandbox, role: companyRole } = useCompany()
  // The invoicing-only role reaches the invoice and nothing around it
  // (lib/auth/invoicer-role.ts): the panels whose reads the server refuses
  // for it (collections, kundförlust, the reminder ladder, Peppol and
  // mailbox status, underlag, bilagor) are left out instead of failing.
  const isInvoicer = useIsInvoicer()
  // An action whose route refuses the role is not offered.
  const doors = invoicePageDoors(companyRole)
  const canEmail = useEmailSending()
  const { id } = use(params)
  const router = useRouter()
  const { toast } = useToast()
  const supabase = createClient()
  const t = useTranslations('invoice_detail')
  const { appName } = useBranding()
  // Begäran status labels are shared with the payout dialog on the list page.
  const tInvoices = useTranslations('invoices')
  const tCommon = useTranslations('common')
  const tReminders = useTranslations('reminders_setup')
  // The editor's sentence for the month's free emails sent, so both say the same.
  const tShell = useTranslations('invoice_editor_shell')
  const tForm = useTranslations('invoice_editor_form')
  // The editor's sentence for settings that did not load, before a send from the split button.
  const tEditor = useTranslations('invoice_editor')
  const tPaymentDetails = useTranslations('invoice_payment_details')
  const tLinkBooked = useTranslations('link_booked_voucher')
  const locale = useLocale()
  const downloadLocale: ErrorLocale = locale.startsWith('sv') ? 'sv' : 'en'
  const downloadFailureCopy = {
    timeout: tCommon('download_timeout'),
    network: tCommon('download_network'),
  }

  const [invoice, setInvoice] = useState<InvoiceWithRelations | null>(null)
  // Read only for an invoice made under a VAT registration in another country.
  const { registrations: vatRegistrations } = useVatRegistrations({ enabled: !!invoice?.vat_registration_id })
  const vatPurposeLabel = useVatPurposeLabel()
  // The list this invoice was opened from, as it was then (its view, search
  // and sort): where the top bar's link back and a removal lead. The plain
  // list when the invoice was reached some other way.
  const listKind = invoice?.document_type === 'quote' ? 'quotes' : 'invoices'
  const listHref = useListReturnHref(listContextKey(listKind, company?.id), `/${listKind}`, id)
  // The list keeps what it showed while nothing changes
  // (lib/invoices/invoice-list-last-read.ts). Leaving this page for anything
  // but the list or another invoice of it (an editor, a credit note, another
  // area) drops it: what is done there is not in it. Read when the page has
  // gone, so the address is already the next page's.
  useEffect(
    () => () => {
      if (!keepsLastRead(window.location.pathname, INVOICE_LIST_PATHS, INVOICE_RECORD_BASE)) invoiceListLastRead.clear()
    },
    [],
  )
  // Every click on this page but a link back to the list or to another
  // invoice of it, or the pager, drops the list's remembered rows: any other
  // may start a change (a button, a menu item, a dialog the page opened, which
  // React reaches through its portal), whatever write it leads to.
  const dropListMemoryOnClick = (event: { target: EventTarget }) => {
    if (!clickKeepsLastRead(event.target, INVOICE_LIST_PATHS, INVOICE_RECORD_BASE, window.location.origin)) {
      invoiceListLastRead.clear()
    }
  }
  // The rows' periodisering schedules, for "Ändra periodisering".
  const accrualSchedules = useInvoiceAccrualSchedules(
    { invoiceId: id },
    !!invoice?.items?.some(itemHasAccrual),
  )
  const [reminders, setReminders] = useState<ReminderHistoryRow[]>([])
  const [deliveries, setDeliveries] = useState<InvoiceDeliveryView[]>([])
  // An empty deliveries list means "nothing was ever sent through Accounted".
  // A failed read also produces an empty list, and the two must never be
  // conflated: the archived PDF the customer received is the räkenskapsunderlag
  // (BFL 7 kap), and a freshly re-rendered one is a different document.
  const [deliveriesUnreadable, setDeliveriesUnreadable] = useState(false)
  // Set when the archived copy could not be produced, so the user is asked
  // instead of being handed a substitute that looks like the original.
  const [pdfArchiveIssue, setPdfArchiveIssue] = useState<'history' | 'document' | null>(null)
  // Which action raised that question: the dialog's fallback must do what the
  // user originally asked for (open in the browser vs save the file), not
  // silently switch mechanism (#1190).
  const [pdfIntent, setPdfIntent] = useState<'download' | 'preview'>('download')
  // A PDF the route refused for want of payment details: the panel opens
  // with its fields, and once they are saved the download runs again (a
  // preview is offered on the saved toast: a new tab needs a click).
  const [payeeFixFor, setPayeeFixFor] = useState<'download' | 'preview' | null>(null)
  // Payment history backing the new Betalningsstatus card. Fetched alongside
  // the invoice itself so the card stays in sync with paid_amount /
  // remaining_amount on the invoice row.
  const [payments, setPayments] = useState<
    Array<{
      id: string
      payment_date: string
      // null for a voucher standing in for a missing sub-ledger row (#2019
      // leftovers): the voucher's settlement amount needs its lines.
      amount: number | null
      currency: string
      journal_entry_id: string | null
      voucher_series: string | null
      voucher_number: number | null
      // Settled by kvittning against a supplier invoice (invoice_payments.source 'setoff').
      setoff?: boolean
    }>
  >([])
  // The öre each payment holds beside its amount, by payment id
  // (lib/invoices/paid-by-customer.ts): null when they could not be read.
  const [paymentOre, setPaymentOre] = useState<ReadonlyMap<string, number> | null>(null)
  // Posted payment vouchers keyed on this invoice, for the case where the
  // header reads paid but no payment row exists (#2213): null when either
  // lookup failed, so the row never asserts a provenance it cannot know.
  const [paymentVouchers, setPaymentVouchers] = useState<PaymentVoucherRef[] | null>([])
  // ROT/RUT begäran rows this invoice is part of (fakturamodellen). Empty
  // for invoices without a deduction and for claimed invoices whose begäran
  // has not been generated yet; the Skattereduktion card reads it.
  const [payoutRequests, setPayoutRequests] = useState<
    Array<{
      id: string
      requested_amount: number
      decided_amount: number | null
      status: string
      name: string
      created_at: string
      submitted_at: string | null
      decided_at: string | null
    }>
  >([])
  // Display form of the ROT/RUT personnummer (YYYYMMDD-XXXX). The row the
  // browser holds carries only ciphertext + last four digits, and it must
  // never hold both a mask and the last four (that is the full number), so
  // the mask is fetched from the server for invoices with a claim.
  // undefined = not fetched yet, null = nothing stored or unreadable.
  const [deductionPersonnummerMasked, setDeductionPersonnummerMasked] = useState<
    string | null | undefined
  >(undefined)
  // The buyers who share the deduction, when they are two or more.
  const [deductionBuyers, setDeductionBuyers] = useState<ShownDeductionBuyer[] | null>(null)
  // crm#1131: the verifikat behind an invoice registered from the books, whose
  // underlag is the original invoice. null until read, and for every other
  // invoice. `documents` is null when the list could not be read, which must
  // never be shown as "nothing attached".
  const [registrationVoucher, setRegistrationVoucher] = useState<{
    label: string | null
    documents: Array<{ id: string; file_name: string }> | null
  } | null>(null)
  const [creditNote, setCreditNote] = useState<Invoice | null>(null)
  // Whether the credit notes leave nothing for the credit page: they reach
  // the invoice's total, or one was left half-created. Until then the rest of
  // the invoice can still be credited there, in part.
  const [creditNotesCoverInvoice, setCreditNotesCoverInvoice] = useState(true)
  // The credit note whose credit was undone (Ångra kreditering): kept with
  // its number, so the invoice links it and is not credited again here.
  const [undoneCreditNote, setUndoneCreditNote] = useState<Invoice | null>(null)
  const [showUncreditDialog, setShowUncreditDialog] = useState(false)
  const [showCopyToCustomers, setShowCopyToCustomers] = useState(false)
  const [originalInvoice, setOriginalInvoice] = useState<(Invoice & OriginalAfterCredits & RefundPlanOriginal) | null>(null)
  // The credit this credit note and the invoice's earlier ones paid other
  // invoices with; null until it is read, and no refund is offered before.
  const [creditUsed, setCreditUsed] = useState<Map<string, number> | null>(null)
  // The öresavrundning this credit note booked: what is left to refund is told
  // with it (refundLedgerAmount). null when it could not be read.
  const [creditBookedOre, setCreditBookedOre] = useState<number | null>(null)
  const [convertedFromInvoice, setConvertedFromInvoice] = useState<Invoice | null>(null)
  // Offert: the invoice created from this quote (converted_from_id points
  // back here), and the accept/decline round trip.
  const [quoteInvoice, setQuoteInvoice] = useState<Invoice | null>(null)
  // crm#1196: every live invoice made from the quote, oldest first: a quote
  // can be invoiced in parts, and the page shows invoiced so far.
  const [quoteInvoices, setQuoteInvoices] = useState<
    Array<{ id: string; invoice_number: string | null; status: string; subtotal: number | null }>
  >([])
  const [showQuotePartDialog, setShowQuotePartDialog] = useState(false)
  // Offert -> kundorder: the live order created from this quote, if any. Its
  // presence locks the decision and moves invoicing to the order.
  const [quoteOrder, setQuoteOrder] = useState<{ id: string; order_number: string | null } | null>(null)
  const [showExpiredOrderDialog, setShowExpiredOrderDialog] = useState(false)
  const [isDeciding, setIsDeciding] = useState(false)
  const [showExpiredAcceptDialog, setShowExpiredAcceptDialog] = useState(false)
  const [showExpiredConvertDialog, setShowExpiredConvertDialog] = useState(false)
  // crm#1202: a yes recorded on a quote the customer has not been sent is
  // confirmed first (which action, so the dialog can name it).
  const [unsentQuoteAction, setUnsentQuoteAction] = useState<'accept' | 'invoice' | 'order' | null>(null)
  const [showPaymentDialog, setShowPaymentDialog] = useState(false)
  const [showRefundDialog, setShowRefundDialog] = useState(false)
  const [showSendDialog, setShowSendDialog] = useState(false)
  const [sendDialogMode, setSendDialogMode] = useState<'email' | 'manual'>('email')
  // #2399: "Ladda ner PDF" on a document that is not issued yet. The render
  // carries the UTKAST stamp, so the page asks before the file exists and
  // offers the path to the real document.
  const [draftDownloadPrompt, setDraftDownloadPrompt] = useState<Exclude<
    DraftDownloadDecision,
    'download'
  > | null>(null)
  // Set when the user picked "... och ladda ner" in that prompt: the manual
  // send dialog's success then queues the download of the issued document.
  const [downloadAfterSend, setDownloadAfterSend] = useState(false)
  // The id of the invoice whose issued PDF is wanted, not a flag: the detail
  // pager keeps this component mounted across ArrowLeft/ArrowRight, so a
  // queue bound to "whatever is mounted" would download the neighbour.
  const [downloadQueued, setDownloadQueued] = useState<string | null>(null)
  // The issued document is downloaded once the refetch after mark-sent has
  // landed: only then does the source resolver see the new status and the
  // archived copy, and the toast names the real document, not the draft.
  useEffect(() => {
    if (!downloadQueued || !invoice) return
    if (invoice.id !== downloadQueued) {
      // Paged away before the download ran: drop it rather than hand over
      // another invoice's file.
      setDownloadQueued(null)
      return
    }
    if (invoice.status === 'draft') return
    setDownloadQueued(null)
    void downloadPDF()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [downloadQueued, invoice])
  // ?download=1: the invoice editor's "Markera som skickad och ladda ner"
  // lands here after mark-sent. The issued PDF goes through the same queue,
  // so it is the archived copy the customer is to get, and the flag leaves
  // the URL so a reload does not download it again.
  const searchParams = useSearchParams()
  const downloadOnArrival = searchParams.get('download') === '1'
  useEffect(() => {
    if (!downloadOnArrival) return
    setDownloadQueued(id)
    router.replace(`/invoices/${id}`, { scroll: false })
  }, [downloadOnArrival, id, router])
  const [isConverting, setIsConverting] = useState(false)
  const [isCreatingOrder, setIsCreatingOrder] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  // The last read failed. With this invoice not on screen the page says so in
  // place of it; the invoice already on screen stays, with one line above.
  const [loadFailed, setLoadFailed] = useState(false)
  // No invoice under this id (deleted, or a wrong link): not a failure to retry.
  const [notFound, setNotFound] = useState(false)
  const [isUpdating, setIsUpdating] = useState(false)
  const [isDownloading, setIsDownloading] = useState(false)
  const [isDownloadingPeppol, setIsDownloadingPeppol] = useState(false)
  // Betalningsbekräftelse (#1693): the paid re-render handed to the customer.
  const [isDownloadingConfirmation, setIsDownloadingConfirmation] = useState(false)
  const [showConfirmationSendDialog, setShowConfirmationSendDialog] = useState(false)
  // "Skicka igen" (crm#1339): the archived invoice emailed once more as a copy.
  const [showResendDialog, setShowResendDialog] = useState(false)
  const [isPreparingPeppol, setIsPreparingPeppol] = useState(false)
  const [isSendingPeppol, setIsSendingPeppol] = useState(false)
  // A send stopped at what the month includes: the service to open or ask for more of, and the mailbox the send was for (null: Peppol).
  const [usageCharge, setUsageCharge] = useState<{ kind: UsageKind; included: number; unitPriceOre: number; byraName: string | null; mailbox: DigitalMailboxProviderId | null } | null>(null)
  const [showPeppolSendDialog, setShowPeppolSendDialog] = useState(false)
  // Why the last press in the Peppol dialog was refused. It stays in the footer
  // until the next press, as in the email dialog: a send the Peppol rules stop
  // leaves no delivery on the page to say it. A dialog opened again starts
  // clean, and one closed meanwhile, or left with the page, gets the toast.
  const [peppolRefusalState, setPeppolRefusal] = useState<PeppolRefusalState | null>(null)
  const peppolRefusal = peppolRefusalForInvoice(peppolRefusalState, invoice?.id)
  const peppolDialogOpenRef = useRef(false)
  useEffect(() => {
    peppolDialogOpenRef.current = showPeppolSendDialog
    if (showPeppolSendDialog) setPeppolRefusal(null)
    return () => {
      peppolDialogOpenRef.current = false
    }
  }, [showPeppolSendDialog])
  // A file uploading into the Peppol dialog's Bilagor: the send waits (crm#1545).
  const [peppolAttachmentsBusy, setPeppolAttachmentsBusy] = useState(false)
  // The send dialog's own check (a dry run of the send: every gate and BIS
  // rule, nothing written, no network): Send waits for it and stays off while
  // the invoice would be refused. The reason stays visible on the page too.
  const [peppolCheck, setPeppolCheck] = useState<'idle' | 'checking' | 'clear' | 'refused'>('idle')
  // Bumped as a real send starts: a check begun before it answers for an
  // older state and is dropped, so it never overwrites the send's answer.
  const peppolSendGeneration = useRef(0)
  // A real send running: the check does not start meanwhile (the send after a
  // usage charge opens the dialog and sends at once).
  const peppolSendInFlight = useRef(false)
  // As the send dialog opens, and again once a Bilaga has finished uploading
  // into it, the send runs as a dry run, so a refusal (a BIS rule such as no
  // Märkning or Er referens, a gate) is said before Send is pressed. A usage
  // cap, a server error or a check that does not answer do not hold Send: the
  // send itself answers those. A clean check clears a dry-run refusal: the
  // invoice has changed enough for the preview gates to pass.
  const peppolCheckInvoiceId = invoice?.id ?? null
  useEffect(() => {
    if (!showPeppolSendDialog || peppolAttachmentsBusy || !peppolCheckInvoiceId) return
    if (peppolSendInFlight.current) return
    const generation = peppolSendGeneration.current
    let cancelled = false
    // Dropped once the dialog closed or a real send started since: its answer is the newer one.
    const stale = () => cancelled || peppolSendInFlight.current || generation !== peppolSendGeneration.current
    void (async () => {
      setPeppolCheck('checking')
      try {
        const response = await fetch(`/api/invoices/${peppolCheckInvoiceId}/peppol/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dry_run: true }),
          // A stalled check lands in the catch below and lets Send go.
          signal: AbortSignal.timeout(PEPPOL_CHECK_TIMEOUT_MS),
        })
        let body: { error?: { code?: string } } | null = null
        try {
          body = await response.json() as { error?: { code?: string } } | null
        } catch {
          // Best effort: if the refusal envelope stalls past the timeout, the
          // check must not hold Send on status alone.
          if (!stale()) {
            setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, null))
            setPeppolCheck('clear')
          }
          return
        }
        if (stale()) return
        if (response.ok || !peppolSendRefused(response.status, body?.error?.code)) {
          setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, null))
          setPeppolCheck('clear')
          return
        }
        const reason = getUserErrorMessage(body, {
          context: 'invoice',
          locale: locale.startsWith('sv') ? 'sv' : 'en',
          fallback: t('peppol_send_failed_description'),
        })
        setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, reason))
        setPeppolCheck('refused')
      } catch {
        // Best effort: an unreachable or stalled check never holds Send.
        if (!stale()) {
          setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, null))
          setPeppolCheck('clear')
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [showPeppolSendDialog, peppolAttachmentsBusy, peppolCheckInvoiceId, locale, t])
  // Whether this deployment has a contracted Access Point switched on; the
  // menu item stays a truthful "provider required" note otherwise.
  const [peppolTransportAvailable, setPeppolTransportAvailable] = useState(false)
  // Per-company grant from the operators; without it the send item explains
  // how to ask instead of pretending to work.
  const [peppolAccess, setPeppolAccess] = useState<{
    send_enabled: boolean
    max_sends: number | null
    sent_count: number
    remaining_sends: number | null
  } | null>(null)
  const [peppolDeliveries, setPeppolDeliveries] = useState<PeppolDeliveryView[]>([])
  // The invoice the Peppol rows were read for: after a switch to another
  // invoice whose read fails, the rows still belong to the previous one.
  const [peppolDeliveriesFor, setPeppolDeliveriesFor] = useState<string | null>(null)
  // When the deliveries were read: the clock the "not confirmed yet" line
  // measures against, set with the rows so rendering stays pure.
  const [peppolReadAt, setPeppolReadAt] = useState<number | null>(null)
  // Kivra and Billo (lib/invoices/digital-mailbox-view.ts): the providers the
  // company sends through, as this invoice can use them, and its dispatches.
  // Kept with the invoice it was read for, so a pager step never shows
  // another invoice's items or rows.
  const [mailboxState, setMailboxState] = useState<{ invoiceId: string; view: InvoiceMailboxView } | null>(null)
  const [mailboxConfirmProvider, setMailboxConfirmProvider] = useState<DigitalMailboxProviderId | null>(null)
  const [isSendingMailbox, setIsSendingMailbox] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  // Collections: the invoice's case and the handover dialog. Only a customer
  // invoice of our own can have one; the read is an obligation path and
  // renders an open case whatever the start gates say.
  const collectionEligible =
    !isInvoicer && !!invoice && (invoice.document_type ?? 'invoice') === 'invoice' && !isCreditNoteDocument(invoice) && !invoice.is_self_billed
  const collection = useInvoiceCollection(id, collectionEligible)
  const { tp: tCollections, words: collectionWords } = useCaseWords(collection.data?.availability.displayName ?? null)
  const [showCollectionDialog, setShowCollectionDialog] = useState(false)
  // "Skicka påminnelse" (accounted#104): one reminder now, picked by a person.
  const [showReminderDialog, setShowReminderDialog] = useState(false)
  // Bumped when the handover dialog closes: the overdue banner reads its bank check again.
  const [collectionCheckKey, setCollectionCheckKey] = useState(0)
  // Today's pending collections run, read only where the ladder proposes one:
  // an invoice it proposes points to the run instead of a send of its own.
  const collectionsRun = usePendingCollectionsRun(
    company?.id,
    collection.data?.availability.start === 'ready' && collection.data.availability.connection?.ladderMode === 'staged',
  )
  // Kundförlust (lib/customer-loss, behind CUSTOMER_LOSS_ENABLED): the same
  // invoices as collections, once issued. Decisions already made show
  // whatever the flag says; the menu entries only while it is on.
  const customerLossEligible = collectionEligible && invoice?.status !== 'draft' && invoice?.status !== 'cancelled'
  const customerLoss = useCustomerLoss(id, customerLossEligible)
  const tLoss = useTranslations('customer_loss')
  const [showLossDialog, setShowLossDialog] = useState(false)
  const [showRecoveryDialog, setShowRecoveryDialog] = useState(false)
  const [showFinalizeDialog, setShowFinalizeDialog] = useState(false)
  const [isFinalizing, setIsFinalizing] = useState(false)
  const [nextNumberPreview, setNextNumberPreview] = useState<string | null>(null)
  // Set when the series already has a higher number: the confirm continues it.
  const [seriesContinuation, setSeriesContinuation] = useState<SeriesContinuation | null>(null)
  const [oreRounding, setOreRounding] = useState<boolean>(true)
  const [vatRegistered, setVatRegistered] = useState<boolean>(true)
  const [accountingMethod, setAccountingMethod] = useState<'accrual' | 'cash'>('accrual')
  // #967: register/send without booking; ekonomi books in a separate step.
  const [deferInvoiceBooking, setDeferInvoiceBooking] = useState(false)
  // Company settings from the session cache (lib/reference-data): applied
  // whenever the cached row (re)loads, no request per invoice visit.
  const { settings: companySettings } = useCompanySettings()
  // The last-used mode of the draft's split button (convention 9).
  const { uiState } = useUiState()
  // The periods the checks before a send from that button read the date against.
  const { periods: fiscalPeriods } = useFiscalPeriods()
  useEffect(() => {
    const settings = companySettings
    if (!settings) return
    setOreRounding(settings.ore_rounding ?? true)
    if (typeof settings.vat_registered === 'boolean') {
      setVatRegistered(settings.vat_registered)
    }
    setAccountingMethod(settings.accounting_method === 'cash' ? 'cash' : 'accrual')
    setDeferInvoiceBooking(!!settings.defer_invoice_booking)
    setAutoRemindersEnabled(remindersActiveFor(settings.send_invoice_reminders))
  }, [companySettings])
  const [showBookConfirm, setShowBookConfirm] = useState(false)
  const [showLinkBooked, setShowLinkBooked] = useState(false)
  const [bookVoucherPreview, setBookVoucherPreview] = useState<string | null>(null)
  // null = settings row not loaded; don't promise a reminder schedule then.
  // Otherwise the product-wide kill switch AND the company toggle (crm#95):
  // the toggle alone defaults to on and would claim a schedule nothing runs.
  const [autoRemindersEnabled, setAutoRemindersEnabled] = useState<boolean | null>(null)
  // Reminders on still remind only the invoices the ladder follows (dated
  // after the turn-on, sent from Accounted, nothing stopping it): asked of
  // the policy for this invoice, and read again when its history grows.
  // Read for every invoice still owed (isInvoiceOwed), partly paid included:
  // the policy reminds those too.
  const reminderLadder = useInvoiceReminderLadder(
    id,
    !isInvoicer && autoRemindersEnabled === true && invoice?.id === id && isInvoiceOwed(invoice),
    reminders.length,
  )

  // The plain status, as every invoice surface shows it (lib/invoices/status-display.ts).
  const baseStatus = (
    status: InvoiceStatus,
  ): { label: string; exception: boolean; variant?: StatusChip } => {
    const display = invoiceStatusDisplay(status)
    if (!display) return { label: status, exception: false }
    return { label: tInvoices(display.labelKey), exception: display.chip !== null, variant: display.chip ?? undefined }
  }
  const statusLabel = (status: InvoiceStatus): string => baseStatus(status).label
  const reminderLevelLabel = (level: 1 | 2 | 3): string => t(`reminder_level_${level}`)

  // Latest-request guard for fetchInvoice. A mutation refresh can overlap the
  // pager stepping to a sibling invoice (the component stays mounted, only
  // `id` changes), and without it the older response would commit invoice A's
  // state under invoice B's URL. Only the newest request may write state.
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    fetchInvoice()
  }, [id])

  // Peppol status and transport availability for invoices that can carry an
  // e-invoice; refreshed when the invoice changes state (draft -> sent).
  useEffect(() => {
    if (!invoice || invoice.id !== id) return
    const eligible = (!invoice.document_type || invoice.document_type === 'invoice')
      && !isCreditNoteDocument(invoice)
      && !invoice.is_self_billed
    if (!eligible || isInvoicer) return
    void loadPeppolDeliveries()
    void loadMailbox()
  }, [id, invoice?.id, invoice?.status, invoice?.invoice_number, isInvoicer]) // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Read the delivery history, keeping "read failed" distinct from "nothing
   * has been sent". Both used to arrive as `[]`, which is what let a network
   * blip silently downgrade the invoice download from the archived PDF the
   * customer received to a freshly re-rendered one.
   */
  async function loadDeliveries(): Promise<{
    ok: boolean
    deliveries: InvoiceDeliveryView[]
  }> {
    try {
      const response = await fetch(`/api/invoices/${encodeURIComponent(id)}/deliveries`)
      if (!response.ok) return { ok: false, deliveries: [] }
      const payload = (await response.json()) as { data?: InvoiceDeliveryView[] }
      if (!Array.isArray(payload.data)) return { ok: false, deliveries: [] }
      return { ok: true, deliveries: payload.data }
    } catch {
      return { ok: false, deliveries: [] }
    }
  }

  /**
   * Masked ROT/RUT personnummer from the server, null when absent or
   * unreadable, and the buyers when several share the deduction.
   */
  async function loadDeductionBuyer(): Promise<{ masked: string | null; buyers: ShownDeductionBuyer[] | null }> {
    const unread = { masked: null, buyers: null }
    try {
      const response = await fetch(`/api/invoices/${encodeURIComponent(id)}/rot-rut`)
      if (!response.ok) return unread
      const payload = (await response.json()) as {
        data?: { deduction_personnummer_masked?: string | null; deduction_buyers?: ShownDeductionBuyer[] | null }
      }
      return {
        masked: payload.data?.deduction_personnummer_masked ?? null,
        buyers: payload.data?.deduction_buyers ?? null,
      }
    } catch {
      // null renders "could not be read" (deduction_personnummer_unreadable), never the digits
      return unread
    }
  }

  /**
   * The verifikat behind an invoice registered from the books (crm#1131): its
   * label, and its attached documents through the read the verifikat page
   * lists them with. Each half degrades on its own: without a label the link
   * is unnamed, and an unreadable document list says nothing about underlag.
   */
  async function loadRegistrationVoucher(journalEntryId: string) {
    const [entryRes, documents] = await Promise.all([
      supabase
        .from('journal_entries')
        .select('voucher_series, voucher_number')
        .eq('id', journalEntryId)
        .maybeSingle(),
      fetch(`/api/documents?journal_entry_id=${encodeURIComponent(journalEntryId)}&current_only=true`)
        .then(async (response) => {
          if (!response.ok) return null
          const payload = (await response.json()) as {
            data?: Array<{ id: string; file_name: string }>
          }
          if (!Array.isArray(payload.data)) return null
          return payload.data.map((doc) => ({ id: doc.id, file_name: doc.file_name }))
        })
        .catch(() => null), // null: no original is listed, unlike [] which says it is missing
    ])
    const entry = entryRes.data as {
      voucher_series: string | null
      voucher_number: number | null
    } | null
    return {
      label: entry?.voucher_number != null ? formatVoucher(entry) : null,
      documents,
    }
  }

  async function retryLoadDeliveries() {
    const result = await loadDeliveries()
    setDeliveries(result.deliveries)
    setDeliveriesUnreadable(!result.ok)
    return result
  }

  async function fetchInvoice() {
    const seq = ++fetchSeqRef.current
    // The blocking spinner is reserved for the first load (or stepping to a
    // different invoice via the pager). Refetches after Bokför / status
    // change / finalize / payment / send reconcile BEHIND the mounted page:
    // a one-field state change must not collapse the whole detail view to a
    // spinner, reset scroll, and remount every card.
    if (!invoice || invoice.id !== id) {
      setIsLoading(true)
      // A different invoice: never let the previous one's mask show on it.
      setDeductionPersonnummerMasked(undefined)
      setDeductionBuyers(null)
      // Nor the previous one's original documents.
      setRegistrationVoucher(null)
      setCreditUsed(null)
    } else {
      // The invoice on screen read again: something changed, here or
      // elsewhere, so the list's remembered rows are older than it and go
      // (lib/invoices/invoice-list-last-read.ts).
      invoiceListLastRead.clear()
    }

    const deliveriesPromise = loadDeliveries()
    // One promise: a query builder asks again for each .then().
    const invoiceRead = Promise.resolve(
      supabase
        .from('invoices')
        .select(`
          *,
          customer:customers(*),
          items:invoice_items(*)
        `)
        .eq('id', id)
        .single(),
    )

    // Invoice, reminders, payments, and deliveries all key on the route id: one
    // parallel batch. Only the öre of a paid invoice and the follow-ups below
    // need the invoice row.
    const [
      { data, error },
      { data: reminderData },
      { data: paymentData, error: paymentError },
      deliveryData,
      { data: payoutData },
      paymentVoucherData,
      paymentOreData,
    ] =
      await Promise.all([
        invoiceRead,
        supabase
          .from('invoice_reminders')
          .select(REMINDER_HISTORY_COLUMNS)
          .eq('invoice_id', id)
          .not('sent_at', 'is', null)
          .order('sent_at', { ascending: false }),
        // Payment history for the Betalningsstatus card. Joins the
        // journal_entries row to get voucher_series + voucher_number so each
        // payment row can link to its verifikat. Manual payments (no tx, no
        // JE) still surface with the amount + date.
        supabase
          .from('invoice_payments')
          .select(
            'id, payment_date, amount, currency, journal_entry_id, source, journal_entries(voucher_series, voucher_number)',
          )
          .eq('invoice_id', id)
          .order('payment_date', { ascending: true }),
        deliveriesPromise,
        // ROT/RUT begäran this invoice belongs to (usually 0 or 1 rows).
        // RLS scopes the join to the user's companies.
        supabase
          .from('rot_rut_payout_request_items')
          .select(
            'id, requested_amount, decided_amount, request:rot_rut_payout_requests(status, name, created_at, submitted_at, decided_at)',
          )
          .eq('invoice_id', id),
        // Payment vouchers keyed on the invoice: what the Betalningar row
        // falls back to when the header reads paid but no row exists.
        fetchInvoicePaymentVouchers(supabase, id),
        // The öre beside each payment's amount, paid by the customer or back to
        // them: not read for Fakturering, which reads no payments.
        invoiceRead
          .then(({ data }) => {
            if (isInvoicer) return null
            return data && (statesPaid(data) || creditNoteRefundedAmount(data) > 0)
              ? fetchPaymentOre(supabase, data.company_id, data.id)
              : new Map<string, number>()
          })
          .catch(() => {
            // Said on the page: the payments could not be read (paymentGap).
            return null
          }),
      ])

    // A newer fetch owns the page now (pager step or later refresh): commit
    // nothing from this one, not even the failure state.
    if (seq !== fetchSeqRef.current) return

    if (error || !data) {
      // .single() answers PGRST116 when no row matched (RLS hides another
      // company's invoice the same way).
      const missing = (!error && !data) || error?.code === 'PGRST116'
      setNotFound(missing)
      setLoadFailed(!missing)
      setIsLoading(false)
      return
    }
    setNotFound(false)
    setLoadFailed(false)

    // Sort items by sort_order
    if (data.items) {
      data.items.sort((a: InvoiceItem, b: InvoiceItem) => a.sort_order - b.sort_order)
    }

    setInvoice(data as InvoiceWithRelations)
    setDeliveries(deliveryData.deliveries)
    setDeliveriesUnreadable(!deliveryData.ok)

    if (reminderData) {
      setReminders(reminderData as ReminderHistoryRow[])
    }

    if (paymentData) {
      type PaymentRow = {
        id: string
        payment_date: string
        amount: number
        currency: string
        journal_entry_id: string | null
        source: string | null
        journal_entries: { voucher_series: string | null; voucher_number: number | null } | null
      }
      setPayments(
        (paymentData as unknown as PaymentRow[]).map((p) => ({
          id: p.id,
          payment_date: p.payment_date,
          amount: p.amount,
          currency: p.currency,
          journal_entry_id: p.journal_entry_id,
          voucher_series: p.journal_entries?.voucher_series ?? null,
          voucher_number: p.journal_entries?.voucher_number ?? null,
          setoff: p.source === 'setoff',
        })),
      )
    }
    // A failed rows query leaves `payments` at its previous value, so the
    // count alone cannot say "no rows"; null here makes the gap unreadable.
    setPaymentVouchers(paymentError ? null : paymentVoucherData)
    setPaymentOre(paymentError ? null : paymentOreData)

    type PayoutRow = {
      id: string
      requested_amount: number
      decided_amount: number | null
      request:
        | { status: string; name: string; created_at: string; submitted_at: string | null; decided_at: string | null }
        | { status: string; name: string; created_at: string; submitted_at: string | null; decided_at: string | null }[]
        | null
    }
    setPayoutRequests(
      ((payoutData ?? []) as unknown as PayoutRow[]).flatMap((row) => {
        const req = Array.isArray(row.request) ? row.request[0] : row.request
        if (!req) return []
        return [
          {
            id: row.id,
            requested_amount: Number(row.requested_amount),
            decided_amount: row.decided_amount === null ? null : Number(row.decided_amount),
            status: req.status,
            name: req.name,
            created_at: req.created_at,
            submitted_at: req.submitted_at,
            decided_at: req.decided_at,
          },
        ]
      }),
    )

    if (seq !== fetchSeqRef.current) return

    // Related documents need the invoice row but do not gate the main detail
    // view. Resolve them together after first paint and fill their links in.
    setIsLoading(false)
    void Promise.all([
        (data.deduction_total ?? 0) > 0
          ? loadDeductionBuyer()
          : Promise.resolve(null),
        !data.credited_invoice_id &&
        // partially_paid: what an undone credit can restore (the undone credit note is linked).
        ['sent', 'paid', 'partially_paid', 'overdue', 'credited'].includes(data.status)
          ? supabase
              .from('invoices')
              .select('id, invoice_number, status, credit_undone_at, total, creation_complete')
              .eq('credited_invoice_id', id)
              .or('status.neq.cancelled,credit_undone_at.not.is.null')
          : Promise.resolve(null),
        data.credited_invoice_id
          ? supabase
              .from('invoices')
              .select(
                'id, invoice_number, status, journal_entry_id, paid_at, paid_amount, total, remaining_amount, deduction_total, deduction_reclaimed_total, credit_notes:invoices!credited_invoice_id(id, status, creation_complete, total, deduction_total, paid_amount, journal_entry_id, created_at)',
              )
              .eq('id', data.credited_invoice_id)
              .single()
          : Promise.resolve(null),
        data.converted_from_id
          ? supabase
              .from('invoices')
              .select('id, invoice_number, document_type')
              .eq('id', data.converted_from_id)
              .single()
          : Promise.resolve(null),
        data.document_type === 'quote'
          ? supabase
              .from('invoices')
              .select('id, invoice_number, status, subtotal')
              .eq('converted_from_id', id)
              .neq('status', 'cancelled')
              .order('created_at', { ascending: false })
          : Promise.resolve(null),
        data.document_type === 'quote'
          ? supabase
              .from('sales_orders')
              .select('id, order_number')
              .eq('source_invoice_id', id)
              .neq('status', 'cancelled')
              .order('created_at', { ascending: false })
              .limit(1)
          : Promise.resolve(null),
        isRegisteredFromBooks(data, data.items)
          ? loadRegistrationVoucher(data.journal_entry_id)
          : Promise.resolve(null),
      ]).then(([deductionBuyer, creditNoteRes, originalRes, convertedRes, invoicedRes, orderedRes, registration]) => {
        // Deferred writes need the same guard: they land after first paint
        // and would otherwise attach the previous invoice's related documents
        // to the one the pager has since navigated to.
        if (seq !== fetchSeqRef.current) return
        setDeductionPersonnummerMasked(deductionBuyer?.masked ?? null)
        setDeductionBuyers(deductionBuyer?.buyers ?? null)
        const creditNotes = (creditNoteRes?.data ?? []) as Array<Invoice & { creation_complete?: boolean | null }>
        setCreditNote(creditNotes.find((c) => c.status !== 'cancelled') ?? null)
        setCreditNotesCoverInvoice(
          creditNotes.some((c) => c.status !== 'cancelled' && c.creation_complete === false) ||
            creditsCoverInvoice(data, creditNotes),
        )
        setUndoneCreditNote(creditNotes.find((c) => !!c.credit_undone_at) ?? null)
        if (originalRes?.data) {
          // Its credit notes ride along (credit_notes) for settledByCredits and the refund.
          const original = originalRes.data as unknown as Invoice & OriginalAfterCredits & RefundPlanOriginal
          setOriginalInvoice(original)
          Promise.all([
            readCreditNoteCreditUsed(supabase, data.company_id, [data, ...earlierCreditNotes(data, original.credit_notes)]),
            // Read before a first refund too, so the row is right at once after it.
            readCreditNoteBookedOre(supabase, data.company_id, data).catch(() => {
              // Not read: the row says so, and the refund dialog reads it itself.
              return null
            }),
          ]).then(
            ([used, bookedOre]) => {
              if (seq !== fetchSeqRef.current) return
              setCreditUsed(used)
              setCreditBookedOre(bookedOre)
            },
            // Not read: no refund is offered, as when the original is not.
            () => {
              if (seq === fetchSeqRef.current) setCreditUsed(null)
            },
          )
        }
        if (convertedRes?.data) {
          setConvertedFromInvoice(convertedRes.data as Invoice)
        }
        setQuoteInvoice((invoicedRes?.data?.[0] as Invoice | undefined) ?? null)
        setQuoteInvoices(
          [...((invoicedRes?.data ?? []) as Array<{ id: string; invoice_number: string | null; status: string; subtotal: number | null }>)].reverse(),
        )
        setQuoteOrder(
          (orderedRes?.data?.[0] as { id: string; order_number: string | null } | undefined) ?? null,
        )
        setRegistrationVoucher(registration)
      })
  }

  // #967: deferred booking: create the revenue verifikat afterwards.
  // Confirm-before-posting (convention 10): booking an invoice writes an
  // immutable verifikat, so describe the outcome first. The predicted voucher
  // number is indicative; the toast afterwards reports what actually landed.
  // The series and period are the booking's own (invoiceBookVoucherPreviewUrl).
  // The answer depends on the invoice and the page stays mounted when the
  // pager steps, so only the newest request may write the preview.
  const bookPreviewSeqRef = useRef(0)
  function openBookConfirm() {
    const seq = ++bookPreviewSeqRef.current
    setShowBookConfirm(true)
    setBookVoucherPreview(null)
    if (!invoice) return
    fetch(invoiceBookVoucherPreviewUrl(invoice))
      .then((r) => r.json())
      .then(({ data }) => {
        if (seq !== bookPreviewSeqRef.current) return
        if (data?.next != null) setBookVoucherPreview(`${data.series}${data.next}`)
      })
      .catch(() => {}) // a preview only: the dialog books without showing the next number
  }

  async function handleBook() {
    if (!invoice) return
    setIsUpdating(true)
    try {
      const response = await fetch(`/api/invoices/${invoice.id}/book`, { method: 'POST' })
      const data = await response.json()
      if (!response.ok) {
        const message = getUserErrorMessage(data, { locale: locale as ErrorLocale, fallback: t('book_failed_fallback') })
        throw new Error(message)
      }
      toast(outcomeToast({ title: t('booked_title'), description: t('booked_description') }, data.warnings, downloadLocale))
      // Awaited so the Bokför button's pending state covers the in-place
      // refresh: the spinner stops when the page shows the booked state.
      await fetchInvoice()
    } catch (error) {
      toast({
        title: t('book_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    } finally {
      setIsUpdating(false)
    }
  }

  async function updateStatus(status: 'sent' | 'cancelled') {
    if (!invoice) return
    setIsUpdating(true)

    try {
      if (status === 'sent') {
        // Use mark-sent API for proper bookkeeping
        const response = await fetch(`/api/invoices/${invoice.id}/mark-sent`, {
          method: 'POST',
        })
        if (!response.ok) {
          const data = await response.json()
          throw new Error(getUserErrorMessage(data, { locale: locale as ErrorLocale, fallback: t('mark_sent_failed_fallback') }))
        }
      } else {
        // Only a quote or a proforma is cancelled here (the menu offers
        // nothing else); the route refuses the rest and records who did it.
        const response = await fetch(`/api/invoices/${invoice.id}/cancel`, {
          method: 'POST',
        })
        if (!response.ok) {
          const data = await response.json().catch(() => null)
          throw new Error(
            getUserErrorMessage(data, { context: 'invoice', statusCode: response.status }) ||
              t('fallback_try_again'),
          )
        }
      }

      toast({
        title: t('status_update_toast_title'),
        description: t('status_update_toast_description', { status: statusLabel(status).toLowerCase() }),
      })
      // Awaited: the acting button keeps its pending state until the page
      // reflects the new status (the refetch runs behind the mounted content).
      await fetchInvoice()
      return true
    } catch (error) {
      toast({
        title: t('status_update_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
      return false
    } finally {
      setIsUpdating(false)
    }
  }

  // The invoice has no customer (deleted while the draft existed, crm#263):
  // nobody to number, send or issue it to. The server refuses as well
  // (INVOICE_CUSTOMER_MISSING); this says so before a dialog opens.
  function refuseWithoutCustomer(): boolean {
    if (invoice?.customer) return false
    toast({
      title: t('customer_deleted'),
      description: t('customer_missing_action'),
      variant: 'destructive',
    })
    return true
  }

  function openSendDialog(mode: 'email' | 'manual') {
    if (refuseWithoutCustomer()) return
    setSendDialogMode(mode)
    setShowSendDialog(true)
  }

  async function convertToInvoice() {
    if (!invoice) return
    setIsConverting(true)

    try {
      const response = await fetch(`/api/invoices/${invoice.id}/convert`, {
        method: 'POST',
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(
          getUserErrorMessage(data, { context: 'invoice', statusCode: response.status }) ||
            t('convert_failed_fallback'),
        )
      }

      toast({
        title: t('converted_toast_title'),
        description: t('converted_toast_description', { number: data.data.invoice_number }),
      })

      router.push(`/invoices/${data.data.id}`)
    } catch (error) {
      toast({
        title: t('convert_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    }

    setIsConverting(false)
  }

  /** "Skapa order" on an expired open quote confirms the lapse first, like
   *  startQuoteConvert; an accepted quote past valid_until converts directly. */
  function startQuoteOrder() {
    if (!invoice) return
    if (quoteAwaitsSending(invoice)) {
      setUnsentQuoteAction('order')
      return
    }
    if (isQuoteExpired(invoice)) {
      setShowExpiredOrderDialog(true)
      return
    }
    void convertToOrder()
  }

  // Proforma or offert -> draft kundorder (sibling of convertToInvoice). The
  // service cancels the proforma or marks the quote accepted; the user lands
  // on the new order.
  async function convertToOrder() {
    if (!invoice) return
    setIsCreatingOrder(true)
    try {
      const response = await fetch(`/api/invoices/${invoice.id}/convert-to-order`, {
        method: 'POST',
      })
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        toast({
          title: t('create_order_failed_title'),
          description: getUserErrorMessage(data, {
            locale: locale as ErrorLocale,
            statusCode: response.status,
          }),
          variant: 'destructive',
        })
        setIsCreatingOrder(false)
        return
      }
      toast({
        title: t('order_created_toast_title'),
        description: data?.data?.order_number
          ? t('order_created_toast_description', { number: data.data.order_number })
          : undefined,
      })
      const salesOrderId: string | undefined = data?.sales_order_id ?? data?.data?.id
      if (salesOrderId) {
        router.push(`/sales-orders/${salesOrderId}`)
      } else {
        // 2xx without a parsable body: the order exists, so refresh instead
        // of turning the success into a failure toast.
        router.refresh()
        setIsCreatingOrder(false)
      }
    } catch (error) {
      // Network failure (offline, aborted): the structured envelope never
      // arrived, so map the raw error the same way the convert action does.
      toast({
        title: t('create_order_failed_title'),
        description: getUserErrorMessage(error, { locale: locale as ErrorLocale }),
        variant: 'destructive',
      })
      setIsCreatingOrder(false)
    }
  }

  /**
   * Offert decision (open / accepted / declined). "Expired" is derived from
   * valid_until and never stored, so accepting an expired quote is a plain
   * accept: the confirm dialog only makes the lapse explicit first.
   */
  async function setQuoteDecision(status: QuoteStatus) {
    if (!invoice) return
    setIsDeciding(true)
    try {
      const response = await fetch(`/api/invoices/${invoice.id}/quote-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(
          getUserErrorMessage(data, { context: 'invoice', statusCode: response.status }) ||
            t('quote_decision_failed_fallback'),
        )
      }
      toast({
        title: t('quote_decision_toast_title'),
        description: t(`quote_decision_toast_${status}`),
      })
      await fetchInvoice()
    } catch (error) {
      toast({
        title: t('quote_decision_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    }
    setIsDeciding(false)
  }

  function acceptQuote() {
    if (!invoice) return
    if (quoteAwaitsSending(invoice)) {
      setUnsentQuoteAction('accept')
      return
    }
    if (isQuoteExpired(invoice)) {
      setShowExpiredAcceptDialog(true)
      return
    }
    void setQuoteDecision('accepted')
  }

  /** "Skapa faktura" on an expired open quote confirms the lapse first; an
   *  accepted quote past valid_until is not expired and converts directly. */
  function startQuoteConvert() {
    if (!invoice) return
    if (quoteAwaitsSending(invoice)) {
      setUnsentQuoteAction('invoice')
      return
    }
    if (isQuoteExpired(invoice)) {
      setShowExpiredConvertDialog(true)
      return
    }
    void convertToInvoice()
  }

  /**
   * Fetch and save one specific document, then say truthfully which one it was.
   *
   * The archived delivery is the invoice the customer actually received and is
   * the räkenskapsunderlag kept for 7 years (BFL 7 kap). A re-render comes off
   * today's invoice row, customer row, company settings and logo, so it is a
   * different document whenever any of those moved. It may be served when it
   * is the only thing that exists, but never under the plain "nedladdad" toast
   * that reads as "here is what you sent".
   */
  async function runInvoiceDownload(source: InvoicePdfSource) {
    if (!invoice) return

    if (source.kind === 'unavailable') {
      setPdfIntent('download')
      setPdfArchiveIssue('history')
      return
    }

    setIsDownloading(true)

    try {
      const result = await downloadFile({
        url: source.url,
        filename: `faktura-${invoice.invoice_number ?? `utkast-${invoice.id.slice(0, 8)}`}.pdf`,
        preferServerFilename: true,
        locale: downloadLocale,
        errorContext: 'invoice',
        timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
      })

      if (!result.ok) {
        // A missing archive is not a generation failure and must not offer a
        // silent substitute: hand the choice back to the user.
        if (result.reason === 'server' && source.kind === 'archived') {
          setPdfIntent('download')
          setPdfArchiveIssue('document')
          return
        }
        if (
          result.reason === 'server'
          && refusalCode(result.body) === 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING'
          && fixesPaymentDetailsHere()
        ) {
          askPaymentDetails('download')
          return
        }
        toast({
          title: t('pdf_download_failed_title'),
          description: failureDescription(result, downloadFailureCopy),
          variant: 'destructive',
        })
        return
      }

      const caveat = invoiceDocumentCaveat(source)
      if (caveat) {
        toast({
          title: t('pdf_rerender_downloaded_title'),
          description: t(RERENDER_CAVEAT_KEYS[caveat], { appName }),
        })
      } else {
        toast({
          title: t('pdf_downloaded_title'),
          description: invoice.invoice_number
            ? t('pdf_downloaded_with_number', { number: invoice.invoice_number })
            : t('pdf_downloaded_draft'),
        })
      }
    } catch (error) {
      toast({
        title: t('pdf_download_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    } finally {
      setIsDownloading(false)
    }
  }

  /**
   * Turn a refusal from the PDF route into the sentence the user needs. The
   * route answers with the structured envelope ({ error: { code, message,
   * details } }), and the mapper reads it whole: for a missing payment
   * account it names what is missing for the invoice's currency and where to
   * add it, instead of the generic "Kunde inte skapa PDF:en".
   */
  async function describePdfRouteFailure(response: Response): Promise<string> {
    const body: unknown = await response.json().catch(() => null)
    return getUserErrorMessage(body ?? new Error(t('pdf_generate_failed')), {
      locale: locale as ErrorLocale,
      context: 'invoice',
      statusCode: response.status,
    })
  }

  // Whether the page's payment-details panel can take a refusal for want of
  // payment details: a draft, opened by someone who may write. A viewer, or
  // an issued invoice, gets the refusal's own sentence as before: the panel
  // changes the company's default payee, which is no fix for a sent invoice.
  function fixesPaymentDetailsHere(): boolean {
    return canWrite && !!invoice && isEditableInvoiceDraft(invoice)
  }

  // The PDF route refused for want of payment details: the page's panel
  // takes it from here, with its fields open, where the person can see it.
  function askPaymentDetails(intent: 'download' | 'preview') {
    setPayeeFixFor(intent)
    window.setTimeout(() => {
      document.getElementById(PAYMENT_DETAILS_PANEL_ID)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 0)
  }

  // The panel saved the details and the settings cache is refetched: a
  // refused download runs again (the person already chose it, the draft
  // prompt included). A preview waits for the saved toast's own button.
  async function handlePaymentDetailsSaved() {
    const intent = payeeFixFor
    setPayeeFixFor(null)
    if (intent === 'download') await downloadPDF({ asDraft: true })
  }

  async function downloadPDF(options?: { asDraft?: boolean }) {
    if (!invoice) return
    setPdfArchiveIssue(null)
    // Not issued yet: the render is stamped UTKAST. Ask before the file
    // exists (#2399); `asDraft` is the prompt's own "Ladda ner utkast".
    const decision = draftDownloadDecision(invoice)
    if (decision !== 'download' && !options?.asDraft) {
      setPdfIntent('download')
      setDraftDownloadPrompt(decision)
      return
    }
    await runInvoiceDownload(
      resolveInvoicePdfSource({
        invoiceId: invoice.id,
        invoiceStatus: invoice.status,
        deliveriesLoaded: !deliveriesUnreadable,
        deliveries,
        archivedThroughInvoice: isInvoicer,
      }),
    )
  }

  /**
   * Download the betalningsbekräftelse (#1693). Always a fresh render with the
   * BETALD stamp, never the archived original: the file is named and toasted
   * as a payment confirmation so it is not mistaken for the invoice sent.
   */
  async function downloadPaymentConfirmation() {
    if (!invoice) return
    const source = paymentConfirmationPdfSource(invoice.id)
    setIsDownloadingConfirmation(true)

    try {
      const result = await downloadFile({
        url: source.url,
        filename: `Betalningsbekraftelse-${invoice.invoice_number ?? invoice.id.slice(0, 8)}.pdf`,
        preferServerFilename: true,
        locale: downloadLocale,
        errorContext: 'invoice',
        timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
      })
      if (!result.ok) {
        toast({
          title: t('pdf_download_failed_title'),
          description: failureDescription(result, downloadFailureCopy),
          variant: 'destructive',
        })
        return
      }

      toast({
        title: t('payment_confirmation_downloaded_title'),
        description: t(RERENDER_CAVEAT_KEYS.payment_confirmation),
      })
    } catch (error) {
      toast({
        title: t('pdf_download_failed_title'),
        description: getUserErrorMessage(error, {
          context: 'invoice',
          locale: locale.startsWith('sv') ? 'sv' : 'en',
        }),
        variant: 'destructive',
      })
    } finally {
      setIsDownloadingConfirmation(false)
    }
  }

  /** Email the betalningsbekräftelse to the customer; confirmed up front. */
  async function sendPaymentConfirmation() {
    if (!invoice) return
    try {
      const response = await fetch(`/api/invoices/${invoice.id}/send-payment-confirmation`, {
        method: 'POST',
      })
      const body = await response.json().catch(() => null) as {
        error?: { code?: string; message?: string; message_en?: string }
      } | null
      if (!response.ok) {
        throw body?.error ?? new Error(t('payment_confirmation_send_failed_description'))
      }

      toast({
        title: t('payment_confirmation_sent_title'),
        description: t('payment_confirmation_sent_description', {
          email: invoice.customer?.email ?? '',
        }),
      })
    } catch (error) {
      // A send with no clear answer from the provider may have reached the
      // customer: its title must not read as a failure that invites a retry.
      const unclear = (error as { code?: string } | null)?.code === 'INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED'
      toast({
        title: t(unclear ? 'payment_confirmation_send_unclear_title' : 'payment_confirmation_send_failed_title'),
        description: getUserErrorMessage(error, {
          context: 'invoice',
          locale: locale.startsWith('sv') ? 'sv' : 'en',
        }),
        variant: 'destructive',
      })
    }
  }

  /**
   * Email the invoice to the customer again (crm#1339): the archived PDF they
   * were first sent, or for one never emailed from here the PDF the download
   * gives, marked as a copy unless it is the first email the customer gets
   * (`firstEmail`). Confirmed up front; the new send then shows in the
   * delivery history.
   */
  async function resendInvoice(firstEmail = false) {
    if (!invoice) return
    try {
      const response = await fetch(`/api/invoices/${invoice.id}/resend`, { method: 'POST' })
      const body = await response.json().catch(() => null) as {
        data?: { pdf_source?: string }
        error?: { code?: string; message?: string; message_en?: string }
      } | null
      if (!response.ok) {
        throw body?.error ?? new Error(t('resend_failed_description'))
      }

      toast({
        title: t(body?.data?.pdf_source === 'rendered' ? 'resend_fresh_sent_title' : 'resend_sent_title'),
        description: t(firstEmail ? 'resend_first_sent_description' : 'resend_sent_description', { email: invoice.customer?.email ?? '' }),
      })
      await retryLoadDeliveries()
    } catch (error) {
      // No clear answer from the mail provider: the copy may have arrived, so
      // the title must not read as a failure that invites a retry.
      const unclear = isUnconfirmedSend({ error })
      if (unclear) void retryLoadDeliveries()
      toast({
        title: firstEmail
          ? t(unclear ? 'resend_first_unclear_title' : 'resend_first_failed_title')
          : t(unclear ? 'resend_unclear_title' : 'resend_failed_title'),
        description: getUserErrorMessage(error, {
          context: 'invoice',
          locale: locale.startsWith('sv') ? 'sv' : 'en',
        }),
        variant: 'destructive',
      })
    }
  }

  /**
   * The Peppol XML. A draft without a number downloads as a marked preview
   * with a placeholder number and OCR (accounted#44), never sendable.
   */
  async function downloadPeppolXml() {
    if (!invoice) return
    const preview = !invoice.invoice_number
    setIsDownloadingPeppol(true)

    try {
      const result = await downloadFile({
        url: `/api/invoices/${invoice.id}/peppol${preview ? '?preview=1' : ''}`,
        filename: preview ? `peppol-invoice-preview-${invoice.id}.xml` : `peppol-invoice-${invoice.invoice_number}.xml`,
        preferServerFilename: true,
        locale: downloadLocale,
        errorContext: 'invoice',
        timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
      })
      if (!result.ok) {
        toast({
          title: t('peppol_download_failed_title'),
          description: failureDescription(result, downloadFailureCopy),
          variant: 'destructive',
        })
        return
      }

      toast({
        title: t(preview ? 'peppol_preview_downloaded_title' : 'peppol_downloaded_title'),
        description: t(preview ? 'peppol_preview_downloaded_description' : 'peppol_downloaded_description'),
      })
    } catch (error) {
      toast({
        title: t('peppol_download_failed_title'),
        description: error instanceof Error
          ? getUserErrorMessage(error, { locale: locale.startsWith('sv') ? 'sv' : 'en' })
          : getUserErrorMessage(error, {
              context: 'invoice',
              locale: locale.startsWith('sv') ? 'sv' : 'en',
            }),
        variant: 'destructive',
      })
    } finally {
      setIsDownloadingPeppol(false)
    }
  }

  async function preparePeppolDelivery() {
    if (!invoice) return
    setIsPreparingPeppol(true)

    try {
      const response = await fetch(`/api/invoices/${invoice.id}/peppol`, { method: 'POST' })
      const body = await response.json().catch(() => null) as {
        error?: { code?: string; message?: string; message_en?: string }
      } | null
      if (!response.ok) {
        throw body?.error ?? new Error(t('peppol_prepare_failed_description'))
      }

      toast({
        title: t('peppol_prepared_title'),
        description: t('peppol_prepared_description'),
      })
    } catch (error) {
      toast({
        title: t('peppol_prepare_failed_title'),
        description: error instanceof Error
          ? getUserErrorMessage(error, { locale: locale.startsWith('sv') ? 'sv' : 'en' })
          : getUserErrorMessage(error, {
              context: 'invoice',
              locale: locale.startsWith('sv') ? 'sv' : 'en',
            }),
        variant: 'destructive',
      })
    } finally {
      setIsPreparingPeppol(false)
    }
  }

  async function loadPeppolDeliveries() {
    const forId = id
    try {
      const response = await fetch(`/api/invoices/${encodeURIComponent(forId)}/peppol/deliveries`)
      if (!response.ok) return
      const payload = (await response.json()) as {
        data?: PeppolDeliveryView[]
        transport?: { available?: boolean }
        access?: { send_enabled: boolean; max_sends: number | null; sent_count: number; remaining_sends: number | null }
      }
      const rows = Array.isArray(payload.data) ? [...payload.data] : []
      rows.sort((a, b) => (a.status_at < b.status_at ? 1 : a.status_at > b.status_at ? -1 : 0))
      setPeppolDeliveries(rows)
      setPeppolDeliveriesFor(forId)
      setPeppolReadAt(Date.now())
      setPeppolTransportAvailable(payload.transport?.available === true)
      setPeppolAccess(payload.access ?? null)
    } catch {
      // Peppol status is supplementary; the page stays usable without it.
    }
  }

  async function loadMailbox() {
    const forId = id
    try {
      const response = await fetch(`/api/invoices/${encodeURIComponent(forId)}/digital-mailbox`)
      if (!response.ok) return
      setMailboxState({ invoiceId: forId, view: parseInvoiceMailboxView(await response.json()) })
    } catch {
      // Supplementary, like the Peppol status: the page works without it.
    }
  }

  /**
   * Send to the customer's Kivra or Billo mailbox. A draft is issued on the
   * way (numbered, booked, PDF archived) after every refusing check; a
   * customer without a mailbox there leaves it a draft. A delivery that
   * fails after the issue leaves an issued invoice: sending again resends it.
   */
  async function sendToMailbox(provider: DigitalMailboxProviderId) {
    if (!invoice) return
    const providerName = DIGITAL_MAILBOX_PROVIDER_NAMES[provider]
    const errorLocale: ErrorLocale = locale.startsWith('sv') ? 'sv' : 'en'
    setIsSendingMailbox(true)
    try {
      const response = await fetch(`/api/invoices/${encodeURIComponent(invoice.id)}/digital-mailbox/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider }),
      })
      const body = (await response.json().catch(() => null)) as {
        data?: { issued?: boolean; journal_entry_id?: string | null }
        error?: { code?: string; details?: { included?: number; unit_price_ore?: number; byra_name?: string } }
      } | null
      if (body?.error?.code === 'USAGE_LIMIT_REACHED') {
        setUsageCharge({
          kind: `${provider}_send`,
          included: body.error.details?.included ?? 0,
          unitPriceOre: body.error.details?.unit_price_ore ?? 0,
          byraName: body.error.details?.byra_name ?? null,
          mailbox: provider,
        })
      } else if (!response.ok) {
        toast({
          title: t('mailbox_send_failed_title', { provider: providerName }),
          description: getUserErrorMessage(body ?? new Error(`HTTP ${response.status}`), {
            locale: errorLocale,
            context: 'invoice',
            statusCode: response.status,
          }),
          variant: 'destructive',
        })
      } else {
        toast({
          title: t('mailbox_sent_title', { provider: providerName }),
          description: body?.data?.issued
            ? t(body.data.journal_entry_id ? 'mailbox_sent_issued_booked' : 'mailbox_sent_issued', { provider: providerName })
            : t('mailbox_sent_description', { provider: providerName }),
        })
      }
    } catch (error) {
      toast({
        title: t('mailbox_send_failed_title', { provider: providerName }),
        description: getUserErrorMessage(error, { locale: errorLocale, context: 'invoice' }),
        variant: 'destructive',
      })
    } finally {
      setIsSendingMailbox(false)
      setMailboxConfirmProvider(null)
    }
    // Sent or not, the send may have issued the draft and logged a
    // dispatch: show where the invoice stands.
    await fetchInvoice()
    await loadMailbox()
  }

  async function sendViaPeppol() {
    if (!invoice) return
    peppolSendGeneration.current += 1
    peppolSendInFlight.current = true
    setIsSendingPeppol(true)
    setPeppolCheck('idle')
    setPeppolRefusal(null)

    try {
      const response = await fetch(`/api/invoices/${invoice.id}/peppol/send`, { method: 'POST' })
      const body = await response.json().catch(() => null) as {
        data?: { already_submitted?: boolean; issuance?: { ok: boolean } | null }
        error?: { code?: string; message?: string; message_en?: string; details?: { included?: number; unit_price_ore?: number; byra_name?: string } }
      } | null
      if (body?.error?.code === 'USAGE_LIMIT_REACHED') {
        setShowPeppolSendDialog(false)
        setUsageCharge({
          kind: 'peppol_send',
          included: body.error.details?.included ?? 0,
          unitPriceOre: body.error.details?.unit_price_ore ?? 0,
          byraName: body.error.details?.byra_name ?? null,
          mailbox: null,
        })
        return
      }
      if (!response.ok) {
        // The check does not run again as the send ends: Send stays off
        // here as the check would hold it.
        if (peppolSendRefused(response.status, body?.error?.code)) setPeppolCheck('refused')
        throw body?.error ?? new Error(t('peppol_send_failed_description'))
      }

      setShowPeppolSendDialog(false)
      const issuanceFailed = !!body?.data?.issuance && !body.data.issuance.ok
      toast({
        title: t('peppol_sent_title'),
        description: body?.data?.already_submitted
          ? t('peppol_already_sent_description')
          : issuanceFailed
            ? t('peppol_issue_failed_description')
            : t('peppol_sent_description'),
        ...(issuanceFailed ? { variant: 'destructive' as const } : {}),
      })
      await fetchInvoice()
      await loadPeppolDeliveries()
    } catch (error) {
      const reason = error instanceof Error
        ? getUserErrorMessage(error, { locale: locale.startsWith('sv') ? 'sv' : 'en' })
        : getUserErrorMessage(error, {
            context: 'invoice',
            locale: locale.startsWith('sv') ? 'sv' : 'en',
          })
      if (peppolDialogOpenRef.current) setPeppolRefusal({ invoiceId: invoice.id, text: reason, source: 'send' })
      else toast({ title: t('peppol_send_failed_title'), description: reason, variant: 'destructive' })
      // A failed send can still have issued the draft and recorded a failed
      // delivery: show where the invoice stands.
      await fetchInvoice()
      await loadPeppolDeliveries()
    } finally {
      peppolSendInFlight.current = false
      setIsSendingPeppol(false)
    }
  }

  /**
   * Show one specific document in the browser instead of saving it (#1190):
   * granskning should not require leaving the app for the Downloads folder.
   *
   * Which document may be shown is the same question as for the download, and
   * gets the same answer: the archived delivery when it exists, a re-render only
   * with the caveat spelled out, and a question rather than a guess when the
   * delivery history could not be read. Only the mechanism differs, so a tab is
   * opened synchronously (before any await) to keep the click's user activation
   * and stay clear of the popup blocker.
   *
   * The tab comes from openDeferredTab: window.open() with 'noopener' returns
   * null by spec even on success, so the direct call this replaced fired the
   * "popup blocked" toast on every open (#1613 had the same defect).
   *
   * A re-render is probed before the tab is pointed at it: the PDF route
   * refuses with a JSON envelope when the invoice cannot be rendered (no
   * payment account for its currency, for one), and navigating the tab
   * straight to the route showed that JSON raw. The probe runs the same
   * checks without rendering; on refusal the tab is closed again and the
   * message goes in a toast, otherwise the tab gets the real inline URL, so
   * the viewer keeps the invoice filename and the address survives a reload.
   */
  async function runInvoicePreview(source: InvoicePdfSource) {
    if (!invoice) return

    if (source.kind === 'unavailable') {
      setPdfIntent('preview')
      setPdfArchiveIssue('history')
      return
    }

    const tab = openDeferredTab(t('pdf_preview_opening'))
    if (tab.blocked) {
      toast({
        title: t('pdf_preview_blocked_title'),
        description: t('pdf_preview_blocked_description', { appName }),
        variant: 'destructive',
      })
      return
    }

    if (source.kind === 'archived') {
      tab.navigate(source.url)
      return
    }

    try {
      // Bounded: a stalled probe must not leave the placeholder tab open with
      // no word from the app. The abort lands in the catch below.
      const probe = await fetch(invoiceRerenderUrl(invoice.id, { inline: true, probe: true }), {
        signal: AbortSignal.timeout(PDF_PROBE_TIMEOUT_MS),
      })
      if (!probe.ok) {
        tab.close()
        const refusal = await probe.clone().json().catch(() => null)
        if (refusalCode(refusal) === 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING' && fixesPaymentDetailsHere()) {
          askPaymentDetails('preview')
          return
        }
        toast({
          title: t('pdf_preview_failed_title'),
          description: await describePdfRouteFailure(probe),
          variant: 'destructive',
        })
        return
      }
    } catch (error) {
      tab.close()
      toast({
        title: t('pdf_preview_failed_title'),
        description: error instanceof Error
          ? getUserErrorMessage(error, { locale: locale as ErrorLocale, context: 'invoice' })
          : t('fallback_try_again'),
        variant: 'destructive',
      })
      return
    }

    // The user may have closed the placeholder tab while the probe ran; then
    // nothing is shown and the caveat about what would have been shown is moot.
    if (!tab.navigate(invoiceRerenderUrl(invoice.id, { inline: true }))) return

    const caveat = invoiceDocumentCaveat(source)
    if (caveat) {
      toast({
        title: t('pdf_rerender_preview_title'),
        description: t(RERENDER_CAVEAT_KEYS[caveat], { appName }),
      })
    }
  }

  function previewPDF(options?: { asDraft?: boolean }) {
    if (!invoice) return
    setPdfArchiveIssue(null)
    // Same guard as the download: the browser viewer has its own save
    // button, so an unwarned preview is an unwarned download (#2399).
    const decision = draftDownloadDecision(invoice)
    if (decision !== 'download' && !options?.asDraft) {
      setPdfIntent('preview')
      setDraftDownloadPrompt(decision)
      return
    }
    void runInvoicePreview(
      resolveInvoicePdfSource({
        invoiceId: invoice.id,
        invoiceStatus: invoice.status,
        deliveriesLoaded: !deliveriesUnreadable,
        deliveries,
        archivedThroughInvoice: isInvoicer,
      }),
    )
  }

  // "Försök igen" from the archive dialog. Re-reads the delivery history first
  // so a transient list failure resolves back to the archived copy instead of
  // getting stuck on the stale empty state.
  async function retryArchivedDownload() {
    if (!invoice) return
    setIsDownloading(true)
    const result = await retryLoadDeliveries()
    setIsDownloading(false)
    setPdfArchiveIssue(null)
    const source = resolveInvoicePdfSource({
      invoiceId: invoice.id,
      invoiceStatus: invoice.status,
      deliveriesLoaded: result.ok,
      deliveries: result.deliveries,
      archivedThroughInvoice: isInvoicer,
    })
    // The retry is a second attempt at what the user asked for, not a switch to
    // the other mechanism. A preview retry re-resolves the source first, so the
    // tab it opens is no longer inside the original click's activation window;
    // a blocked popup is reported rather than swallowed.
    if (pdfIntent === 'preview') {
      await runInvoicePreview(source)
      return
    }
    await runInvoiceDownload(source)
  }

  // The user explicitly accepted a re-render after being told it is not the
  // document that was sent. The toast still says so.
  async function downloadRerenderAnyway() {
    if (!invoice) return
    setPdfArchiveIssue(null)
    const source = {
      kind: 'rerender' as const,
      url: invoiceRerenderUrl(invoice.id),
      reason: 'archive_unreachable' as const,
    }
    if (pdfIntent === 'preview') {
      await runInvoicePreview(source)
      return
    }
    await runInvoiceDownload(source)
  }

  // Open the finalize dialog and peek the next F-number so the user can see
  // which number they'll get before committing. Read-only; the real number is
  // allocated atomically on confirm and may differ by one if another invoice
  // is created in between. When the series already has a higher number (an
  // import), the dialog offers the number that continues it instead.
  async function openFinalizeDialog() {
    if (refuseWithoutCustomer()) return
    setNextNumberPreview(null)
    setSeriesContinuation(null)
    setShowFinalizeDialog(true)
    try {
      const r = await fetch('/api/invoices/next-number?document_type=invoice')
      if (r.ok) {
        const read = readNextNumberPreview(await r.json())
        setNextNumberPreview(read.preview)
        setSeriesContinuation(read.continuation)
      }
    } catch {
      // Best-effort preview; the dialog still works without it.
    }
  }

  // "Granska & skapa": finalize an unnumbered draft into a real invoice:
  // allocate the F-number and emit invoice.created. After this the invoice
  // behaves like any draft (send / makulera), no longer hard-deletable.
  async function finalizeInvoice() {
    if (!invoice) return

    setIsFinalizing(true)

    try {
      // The confirm said where the series continues: save it first, so the
      // number below is the one the dialog showed.
      if (seriesContinuation) {
        const continued = await continueInvoiceSeries(seriesContinuation)
        if (!continued.ok) throw new Error(getUserErrorMessage(continued.error))
      }

      const response = await fetch(`/api/invoices/${invoice.id}/finalize`, {
        method: 'POST',
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(getUserErrorMessage(data, { locale: locale as ErrorLocale, fallback: t('fallback_try_again') }))
      }

      toast({
        title: t('finalized_toast_title'),
        description: t('finalized_toast_description', { number: data.data?.invoice_number ?? '' }),
      })

      setShowFinalizeDialog(false)
      await fetchInvoice()
    } catch (error) {
      toast({
        title: t('finalize_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    } finally {
      setIsFinalizing(false)
    }
  }

  async function deleteInvoice() {
    if (!invoice) return

    setIsDeleting(true)

    try {
      const response = await fetch(`/api/invoices/${invoice.id}`, {
        method: 'DELETE',
      })

      if (!response.ok) {
        const data = await response.json()
        throw new Error(getUserErrorMessage(data, { locale: locale as ErrorLocale, fallback: t('cancel_failed_fallback') }))
      }

      // Unnumbered drafts are hard deleted ("Ta bort"); numbered drafts are
      // makulerade and keep their number in the series.
      toast(
        invoice.invoice_number && !invoice.credited_invoice_id
          ? {
              title: t('cancelled_toast_title'),
              description: t('cancelled_with_number', { number: invoice.invoice_number }),
            }
          : {
              title: t('removed_toast_title'),
              description: t('removed_toast_description'),
            }
      )

      router.push(invoice.credited_invoice_id ? `/invoices/${invoice.credited_invoice_id}` : listHref)
    } catch (error) {
      toast({
        title: t('cancel_failed_title'),
        description: error instanceof Error ? getUserErrorMessage(error) : t('fallback_try_again'),
        variant: 'destructive',
      })
    }

    setIsDeleting(false)
    setShowDeleteDialog(false)
  }

  if (isLoading) {
    return <DetailPageSkeleton layout="document" />
  }

  // A pager step that failed leaves the previous invoice in state: never show
  // it under this id.
  if (!invoice || ((loadFailed || notFound) && invoice.id !== id)) {
    if (!loadFailed && !notFound) return null
    return (
      <div className="space-y-8" onClickCapture={dropListMemoryOnClick}>
        <PageHeader title={tInvoices('title')} />
        {notFound ? (
          <NotFoundState title={t('not_found')} backHref="/invoices" backLabel={tCommon('back_to_list')} />
        ) : (
          <LoadError title={t('load_failed_title')} onRetry={() => void fetchInvoice()} />
        )}
      </div>
    )
  }

  // Null when the customer was deleted (invoices.customer_id is ON DELETE SET
  // NULL): the page must still render so the draft can be fixed or deleted.
  const customer = invoice.customer
  const customerHasEmail = !!customer?.email
  const docType = ((invoice as Invoice & { document_type?: InvoiceDocumentType }).document_type || 'invoice') as InvoiceDocumentType
  const isProforma = docType === 'proforma'
  const isQuote = docType === 'quote'
  const isDeliveryNote = docType === 'delivery_note'
  const isRealInvoice = docType === 'invoice'
  // Offert: the effective status (expired is derived, never stored) and what
  // can still happen to it. Once an invoice exists the decision is final.
  const quoteStatus = isQuote ? effectiveQuoteStatus(invoice) : null
  // crm#1196: a quote is invoiced, whole or in parts, until fully invoiced.
  // The first invoice locks its decision and the kundorder path
  // (canDecideQuote); a part needs the customer's yes recorded first.
  const quoteProgress = isQuote ? quoteInvoicingProgress(invoice, quoteInvoices) : null
  const canInvoiceQuote =
    isQuote && invoice.status !== 'cancelled' && !quoteOrder && quoteStatus !== 'declined' && !quoteProgress?.fullyInvoiced
  const canPartInvoiceQuote = canInvoiceQuote && quoteStatus === 'accepted' && (quoteProgress?.quoteSubtotal ?? 0) > 0

  const canDecideQuote = isQuote && invoice.status !== 'cancelled' && !quoteInvoice && !quoteOrder
  const canConvertQuote = canDecideQuote && quoteStatus !== 'declined'
  // crm#1202: an unsent quote's one next step is sending it (convention 9).
  // Accept and Skapa faktura move into the menu until it has gone out or the
  // customer has said yes, and confirm there (unsentQuoteAction).
  const quoteDecisionInMenu = isQuote && quoteAwaitsSending(invoice)
  // #1693: only a fully paid faktura has a betalningsbekräftelse to offer.
  const canSendPaymentConfirmation = isPaymentConfirmationEligible(invoice)
  // crm#1339: only an unpaid invoice whose emailed file is in the archive can
  // be sent again as it was, and an unpaid faktura never emailed from here
  // (marked sent by hand) with the PDF the download gives; both marked as a
  // copy. One whose email failed before it left goes as its first email. The
  // route reads the same rules; an unreadable history offers neither.
  const copyEmail = deliveriesUnreadable ? null : invoiceCopyEmail(invoice, invoice.items, deliveries)
  const resendDelivery = copyEmail?.source === 'archived' ? copyEmail.delivery : null
  const resendFresh = copyEmail?.source === 'rendered'
  const resendFirst = copyEmail?.source === 'rendered' && copyEmail.firstEmail
  const canResend = copyEmail !== null && doors.resend
  // Paid header but no payment row (#2213): the row must state where the
  // payment lives instead of implying none happened. When vouchers settled
  // the invoice here without a row, they stand in for the rows.
  const paymentGap = classifyPaymentHistoryGap({
    status: invoice.status,
    paid_at: invoice.paid_at,
    paymentRows: paymentOre ? payments.length : null,
    paymentVouchers,
  })
  const paymentHistory =
    paymentGap.kind === 'vouchers_without_rows'
      ? paymentGap.vouchers.map((v) => ({
          id: v.id,
          payment_date: v.entry_date,
          amount: null,
          currency: invoice.currency,
          journal_entry_id: v.id,
          voucher_series: v.voucher_series,
          voucher_number: v.voucher_number,
        }))
      : payments.map((p) => ({ ...p, amount: p.amount == null ? null : roundOre(p.amount + (paymentOre?.get(p.id) ?? 0)) }))
  const isCreditNote = isCreditNoteDocument(invoice)
  // What the customer has tillgodo on this credit note (follow-up of
  // crm#1435): the same rule the mark-paid door records the refund by.
  const refundPlan =
    isCreditNote && originalInvoice && creditUsed ? planCreditNoteRefund(invoice, originalInvoice, creditUsed) : null
  // The öre its payments hold beside their amounts. Null when they could not be read.
  const paidOre = paymentOre && sumOre([...paymentOre.values()])
  // What left the bank, as paidAmount says what came in. Null when it could not be read.
  const isRefunded = creditNoteRefundedAmount(invoice) > 0
  const refundedAmount = paidOre === null ? null : roundOre(creditNoteRefundedAmount(invoice) - paidOre)
  const booksOnIssue = isCreditNote
    ? !!originalInvoice && creditNoteNeedsJournalEntry(accountingMethod, originalInvoice)
    : accountingMethod === 'accrual' && !deferInvoiceBooking
  // Only a faktura (or kreditfaktura) books at issue. Proformas, offerter and
  // följesedlar are marked sent without a verifikat in every accounting
  // method (issue-and-book-invoice: isRealInvoice), so their labels must not
  // promise one.
  const issuesByBooking = booksOnIssue && isRealInvoice
  // #967: sent under deferred booking; ekonomi books the revenue verifikat
  // from here afterwards.
  const awaitsBooking = accountingMethod === 'accrual' && invoiceAwaitsBooking(invoice)
  const canBookAfterwards = awaitsBooking && canWrite && doors.book
  const preferredSendMode = getCreditNoteSendMode({
    customerHasEmail,
    isSandbox,
    canEmail,
  })
  const creditNoteNeedsRepair =
    isCreditNote &&
    invoice.status === 'sent' &&
    !!originalInvoice &&
    (
      // Credited, or after a partial credit its open amount written.
      !settledByCredits(originalInvoice) ||
      (
        creditNoteNeedsJournalEntry(accountingMethod, originalInvoice) &&
        !invoice.journal_entry_id
      )
    )
  // An unnumbered draft is one saved via "Spara som utkast" that hasn't been
  // finalized: no F-number yet, so it can still be reviewed-and-created or
  // hard-deleted. Once finalized it gets a number and behaves like any draft.
  const isUnnumberedDraft = invoice.status === 'draft' && !invoice.invoice_number && isRealInvoice
  // A numbered draft is issued-but-unsent ("Ej skickad"), distinct from an
  // unnumbered draft ("Utkast"). Display-only: the DB status stays 'draft'.
  const isUnsentNumberedInvoice = invoice.status === 'draft' && !!invoice.invoice_number && isRealInvoice
  // Self-billing invoices we received: the document is the counterparty's, so
  // there is no own PDF to render and no send step: it arrives already booked.
  const isSelfBilled = !!invoice.is_self_billed
  // crm#1131: registered from the books (issued in another system, linked to
  // the verifikat that booked it, no lines here). The invoice is the original
  // kept as underlag on that verifikat, not a render of this row.
  const registeredFromBooks = isRegisteredFromBooks(invoice, invoice.items)
  const registrationDocuments = registeredFromBooks ? registrationVoucher?.documents ?? null : null
  // The link to that verifikat inside the sentence that replaces the lines.
  const registrationVoucherLink = (chunks: React.ReactNode) => (
    <Link href={`/bookkeeping/${invoice.journal_entry_id}`} className={cn(ROW_ACTION_CLASS, 'text-foreground')}>
      {chunks}
    </Link>
  )
  // Made under a VAT registration in another country: which country's, and
  // the kind of sale its treatment states there.
  const vatRegistrationCountry = vatRegistrations.find(
    (row) => row.vat_registration_id === invoice.vat_registration_id,
  )?.country
  const vatRegistrationSale = invoice.vat_registration_id
    ? registrationSalePurposeOf(invoice.vat_treatment_override ?? null)
    : null
  // Our own render is the invoice only for a document issued here. A
  // self-billed invoice is the counterparty's document and a registration is
  // the previous system's, so neither is offered as a generated PDF.
  const offersOwnPdf = hasOwnInvoicePdf(invoice, invoice.items)
  // A draft (no committed verifikat, not sent, not self-billed) can be edited
  // in place (header + lines) via /invoices/{id}/edit. Sent/paid invoices are
  // immutable (BFL); they are corrected with a credit note instead.
  const isEditableDraft = isEditableInvoiceDraft(invoice)
  // A draft with nothing to pay to in its currency: the send, the PDF and the
  // e-faktura all refuse it (hasRequiredInvoicePaymentAccount), so the page
  // says so first and the panel fixes it in place.
  const payeeGap =
    isEditableDraft && !!companySettings && !hasRequiredInvoicePaymentAccount(companySettings, invoice)
  const showPayeePanel = canWrite && (payeeGap || payeeFixFor !== null)
  const isCopyable = canCopyInvoice(invoice)
  // Skapa för fler kunder: the same draft to many customers (a membership
  // fee). Outside the invoicer's route allowlist, so not offered to it, and
  // not on a draft whose customer was deleted: its card is what the rows'
  // VAT rates are compared against.
  const canCopyToCustomers = canWrite && !isInvoicer && !!invoice.customer_id && canCopyInvoiceToCustomers(invoice)
  // ROT/RUT (fakturamodellen): the customer owes total minus the deduction and
  // the rest is claimed from Skatteverket. Same helper as the PDF and the
  // invoice email so all three surfaces state the same "Att betala".
  const amountToPay = getAmountToPay(invoice, { ore_rounding: oreRounding })
  // What the customer paid, the same figure as the PDF and the betalningsbekräftelse. Null when it could not be read.
  const paidAmount = paidOre === null ? null : paidByCustomer({ ...invoice, payment_ore: paidOre }, amountToPay.toPay)
  const deductionItems = invoice.items.filter((i) => Boolean(i.deduction_type))
  const hasRot = deductionItems.some((i) => i.deduction_type === 'rot')
  const hasRut = deductionItems.some((i) => i.deduction_type === 'rut')
  // Grön teknik never shares an invoice with ROT/RUT (refused at creation).
  const hasGronTeknik = deductionItems.some((i) => i.deduction_type === 'gron_teknik')
  const deductionKindLabel = hasRot && hasRut ? 'ROT/RUT' : hasRot ? 'ROT' : 'RUT'
  const deductionRowLabel = hasGronTeknik
    ? t('deduction_row_gron_teknik')
    : t('deduction_row', { kind: deductionKindLabel })
  const showDeduction = amountToPay.deductionApplies && !isDeliveryNote
  // Fastighetsbeteckning / lägenhet live on the ROT and grön teknik lines
  // (one property per invoice in practice); the first such line carries it.
  const rotItem = deductionItems.find((i) => i.deduction_type === 'rot' || i.deduction_type === 'gron_teknik')
  const rotHousing = rotItem?.housing_designation ?? null
  const rotApartment = rotItem?.apartment_number ?? null
  const rotBrf = rotItem?.brf_org_number ?? null
  const skvClaimable = invoice.status === 'paid' && payoutRequests.length === 0
  // "RUT · Städning · 4 tim" under a claimed line, so the claim is visible on
  // the item itself, not only in the PDF. The amount lives in the totals block.
  const deductionLineInfo = (item: InvoiceItem): string => {
    const parts = [
      item.deduction_type === 'gron_teknik'
        ? tInvoices('rot_rut_type_gron_teknik')
        : item.deduction_type === 'rot' ? 'ROT' : 'RUT',
    ]
    const label = workTypeLabel(item.work_type)
    if (label) parts.push(label)
    if (item.labor_hours && item.labor_hours > 0) {
      parts.push(t('deduction_line_hours', { hours: item.labor_hours }))
    }
    return parts.join(' · ')
  }
  const hasAccruedItems = invoice.items.some(itemHasAccrual)
  const latestCompletedDelivery = deliveries.find(
    (delivery) => delivery.status === 'sent' || delivery.status === 'marked_sent',
  )

  // Document title: the number with its kind spelled out ("Faktura 4",
  // "Kreditfaktura K-5", "Proforma 3"), so the doc-type chips the header used
  // to carry become the title itself.
  const titleNumber = invoice.invoice_number ?? ''
  const title = isSelfBilled
    ? t('title_self_billed', { number: invoiceDisplayNumber(invoice as Invoice) })
    : isCreditNote
      ? invoice.invoice_number
        ? t('title_credit_note', { number: titleNumber })
        : t('title_credit_draft')
      : isProforma
        ? t('title_proforma', { number: invoiceDisplayNumber(invoice as Invoice) })
        : isQuote
          ? t('title_quote', { number: invoiceDisplayNumber(invoice as Invoice) })
          : isDeliveryNote
          ? t('title_delivery_note', { number: invoiceDisplayNumber(invoice as Invoice) })
          : invoice.invoice_number
            ? t('title_invoice', { number: titleNumber })
            : t('title_draft')

  // One status element, the line the invoice list and the customer card show
  // (lib/invoices/status-display.ts invoiceRowStatus): overdue follows the
  // due date and the open remainder, a credit note says so whatever its
  // status, and sent and paid render as muted text while everything that
  // deviates gets a chip.
  const rowStatus = invoiceRowStatus(invoice)
  const rowStatusValues =
    rowStatus.values && 'date' in rowStatus.values ? { date: formatDate(rowStatus.values.date) } : rowStatus.values
  const status: { label: string; exception: boolean; variant?: StatusChip } = rowStatus.labelKey
    ? { label: tInvoices(rowStatus.labelKey, rowStatusValues), exception: rowStatus.chip !== null, variant: rowStatus.chip ?? undefined }
    : { label: invoice.status, exception: false }

  // The exact file the customer received, when the archive holds it and the
  // delivery history could be read: the only PDF the page shows inline.
  const pdfSourceForPage = deliveriesUnreadable
    ? null
    : resolveInvoicePdfSource({
        invoiceId: invoice.id,
        invoiceStatus: invoice.status,
        deliveriesLoaded: true,
        deliveries,
        archivedThroughInvoice: isInvoicer,
      })
  const sentDocument = pdfSourceForPage?.kind === 'archived' ? pdfSourceForPage : null

  const metaParts = [
    customer?.name,
    // With the time: several drafts are often made the same day.
    t('created_at', { date: formatDateTime(invoice.created_at) }),
    latestCompletedDelivery?.sent_at
      ? t('sent_on', { date: formatDate(latestCompletedDelivery.sent_at) })
      : null,
  ].filter(Boolean)

  // Secondary actions collapse into one overflow menu (convention 9: one
  // obvious next step in the header, the alternatives behind a caret).
  // A credit note imported without a link names no original: no door issues it.
  const canIssueDraft = !isDeliveryNote && (!isCreditNote || !!invoice.credited_invoice_id)
  // An unnumbered draft of a customer invoice of our own is created and sent
  // on one confirm (SendInvoiceDialog createsInvoice): the split button
  // below. An unnumbered credit note or a received självfaktura (neither is
  // issued through /finalize) keeps "Granska & skapa"; quotes, proformas and
  // följesedlar are never unnumbered drafts (isUnnumberedDraft).
  const sendCreatesInvoice = isUnnumberedDraft && !isCreditNote && !isSelfBilled
  const showManualSendAlternative =
    !isProforma &&
    !isQuote &&
    canIssueDraft &&
    isUnsentNumberedInvoice &&
    preferredSendMode === 'email'
  const canCreateCreditNote =
    isCreditableInvoiceStatus(invoice.status) &&
    isRealInvoice &&
    // A credit note, linked or imported without its original, is never
    // credited (the doors refuse it by the same rule).
    !isCreditNoteDocument(invoice) &&
    // Credited in part (or a partial credit started): the credit page
    // credits more of it, or finishes the one started.
    (!creditNote || !creditNotesCoverInvoice) &&
    !undoneCreditNote
  // Ångra kreditering: the original of a credit note this app issued, or of
  // one already kept as undone by a run that stopped before the original was
  // restored. The server decides (lib/invoices/uncredit-invoice.ts).
  const canUncredit = invoice.status === 'credited' && !!(creditNote ?? undoneCreditNote) && canWrite && doors.uncredit
  // Download/prepare need the F-number (the XML carries it); sending a draft
  // assigns the number server-side, so the menu shows once a provider is on.
  const showPeppolActions = doors.peppol && !isSelfBilled && isRealInvoice && !isCreditNote
    && (!!invoice.invoice_number || peppolTransportAvailable)
  const peppolSendGranted = !!peppolAccess?.send_enabled
  const peppolSendsLeft = peppolAccess?.remaining_sends === null || peppolAccess?.remaining_sends === undefined
    ? true
    : peppolAccess.remaining_sends > 0
  const canSendPeppol = peppolTransportAvailable && peppolSendGranted && peppolSendsLeft
    && PEPPOL_SENDABLE_STATUSES.has(invoice.status)
  // Where the send addresses it: the card's own Peppol id, else 0007 and the org number.
  const peppolRecipientLabel = buyerPeppolRecipientLabel(invoice.customer)
  // Text rows never reach the buyer over Peppol: say so before the send.
  const peppolTextRowsLeftOut = countTextRowsLeftOutOfPeppol(invoice.items)
  const peppolStatusLabel = (status: string) =>
    PEPPOL_STATUS_KEYS.has(status) ? t(`peppol_status_${status}`) : status
  const latestPeppolDelivery = peppolDeliveries[0] ?? null
  // The page's one Peppol sentence (convention 6), while the invoice can
  // still be sent: the latest delivery failed, or the access point has held
  // it for over an hour without news of delivery (after a day: without
  // reporting an outcome at all, which is not the same as not delivered).
  const peppolAttention = PEPPOL_SENDABLE_STATUSES.has(invoice.status)
    ? peppolDeliveryAttention(latestPeppolDelivery, peppolReadAt)
    : null
  // The other way to the buyer. A draft (put back after the failure) can be
  // emailed from here; an issued invoice cannot (the email send issues
  // drafts only), so it offers the PDF to send by hand.
  // "Skicka till Kivra/Billo": the providers the company sends through, for
  // a customer invoice of our own in a sendable status.
  const mailboxView = mailboxState?.invoiceId === invoice.id ? mailboxState.view : EMPTY_INVOICE_MAILBOX_VIEW
  const mailboxActions =
    isRealInvoice && !isCreditNote && !isSelfBilled ? mailboxSendActions(invoice.status, mailboxView.options) : []
  const mailboxConfirmName = mailboxConfirmProvider ? DIGITAL_MAILBOX_PROVIDER_NAMES[mailboxConfirmProvider] : ''
  // The unnumbered draft's split button (convention 9,
  // lib/invoices/draft-send-mode.ts): the face is the way the editor's
  // primary takes (the customer card's "Skickas som", the company's send
  // order, e-post, else by hand), or "Skapa utan att skicka" when that was
  // the last mode used here; the caret lists the other ways with the
  // editor's block reasons, then "Skapa utan att skicka" (the finalize
  // dialog). E-post and by hand open the send dialog,
  // which creates first; Peppol, Kivra and Billo open their own confirms, as
  // the ⋯ menu does.
  const draftSend = sendCreatesInvoice
    ? resolveDraftSendFace({
        context: draftChannelContext({
          canEmail,
          isSandbox,
          isCreditNote,
          currency: invoice.currency,
          vatRegistrationId: invoice.vat_registration_id,
          customer,
          peppolTransportAvailable,
          peppolAccess,
          mailboxOptions: mailboxView.options,
        }),
        customerWay: customer?.invoice_send_way,
        companyOrder: companySettings?.invoice_send_order,
        remembered: uiState?.create_mode?.[DRAFT_SEND_SURFACE],
      })
    : null
  const draftSendLabel = (channel: EditorChannel): string =>
    channel === 'email'
      ? t(issuesByBooking ? 'send_via_email_and_book' : 'send_via_email')
      : channel === 'manual'
        ? t(issuesByBooking ? 'mark_sent_and_book' : 'mark_as_sent')
        : channel === 'peppol'
          ? t('send_via_peppol')
          : t('send_via_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[channel] })
  // Peppol, Kivra and Billo number the draft inside their own send, so what
  // that send would refuse after the number is taken is asked first, as the
  // send dialog asks it (savedDraftPreIssueRefusal), and said in the editor's
  // words where the editor says it before its confirm: a toast, nothing opened.
  const refuseBeforeNumbering = (): boolean => {
    const refusal = savedDraftPreIssueRefusal({ invoice, settings: companySettings, periods: fiscalPeriods })
    if (!refusal) return false
    const text = preIssueRefusalText(refusal, {
      shell: (key) => tShell(key),
      editor: (key) => tEditor(key),
      code: (code) => getUserErrorMessage({ error: { code } }, { locale: downloadLocale, context: 'invoice' }),
    })
    toast({ title: text.title, description: text.message, variant: 'destructive' })
    return true
  }
  const startDraftSend = (channel: EditorChannel) => {
    if (channel === 'email' || channel === 'manual') openSendDialog(channel)
    else if (refuseBeforeNumbering()) return
    else if (channel === 'peppol') setShowPeppolSendDialog(true)
    else setMailboxConfirmProvider(channel)
  }
  const draftSendOptions: SplitButtonOption[] = draftSend
    ? [
        ...draftSend.options.map((option): SplitButtonOption => {
          const reason = option.reason
            ? tShell(CHANNEL_BLOCK_KEYS[option.reason])
            : isMailboxChannel(option.channel)
              ? tShell('channel_mailbox_hint', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[option.channel] })
              : undefined
          return {
            key: option.channel,
            label: draftSendLabel(option.channel),
            icon: canWrite ? PaperAirplaneIcon : LockClosedIcon,
            description: reason,
            disabled: !option.available || !canWrite || isSendingPeppol || isSendingMailbox,
            disabledTitle: !canWrite ? t('viewer_disabled_tooltip') : reason,
            onSelect: () => startDraftSend(option.channel),
          }
        }),
        {
          key: 'create',
          label: tShell('action_create_without_sending'),
          icon: canWrite ? DocumentTextIcon : LockClosedIcon,
          disabled: isFinalizing || !canWrite,
          disabledTitle: !canWrite ? t('viewer_disabled_tooltip') : undefined,
          onSelect: () => void openFinalizeDialog(),
        },
      ]
    : []
  // Remounted per invoice (a way picked by hand never rides the pager to the
  // next draft) and when the face or what can be chosen changes (the Peppol
  // and mailbox reads land after the page), so the face follows them.
  const draftSendKey = draftSend
    ? [
        invoice.id,
        draftSend.face,
        ...draftSend.options.map((option) => `${option.channel}:${option.available}`),
        canWrite,
      ].join('|')
    : ''
  const peppolOtherWay = invoice.status === 'draft'
    ? (canWrite ? { label: t('peppol_failed_email_action'), onClick: () => openSendDialog('email') } : null)
    : { label: t('download_pdf'), onClick: () => void downloadPDF() }
  // The email counterpart (lib/invoices/email-delivery-attention.ts), for a
  // faktura or kreditfaktura: the newest handover was an email the provider
  // reported as not arrived. A Peppol submission or a digital-mailbox send
  // made after it clears it; a Peppol sentence, when there is one, keeps the
  // page's one line.
  const sentOtherWayAt = [
    ...(peppolDeliveriesFor === id ? peppolDeliveries : []).map((delivery) => delivery.submitted_at),
    ...mailboxView.dispatches
      .filter((dispatch) => dispatch.status === 'sent')
      .map((dispatch) => dispatch.created_at),
  ]
  const emailAttention = !isRealInvoice || peppolAttention || deliveriesUnreadable
    ? null
    : emailDeliveryAttention(invoice.status, deliveries, sentOtherWayAt)
  // Issued and booked, but its email was refused before it left: the customer
  // has nothing from here, and the status alone reads as sent. Said only once
  // the Peppol and mailbox rows are read for this invoice: one of them may
  // have reached the customer.
  const otherSendsRead = peppolDeliveriesFor === id && mailboxState?.invoiceId === id
  const emailNeverLeft =
    resendFirst && otherSendsRead && !peppolAttention && !sentOtherWayAt.some(Boolean)
  const showDestructive =
    invoice.status !== 'cancelled' &&
    invoice.status !== 'credited' &&
    (!invoice.credited_invoice_id || invoice.status === 'draft') &&
    (isProforma || isQuote ? doors.cancel : invoice.status === 'draft')
  // Skapa order is the alternative to the header's next step (Skapa
  // faktura / Konvertera), so it lives in the menu with the other
  // alternatives instead of adding a fourth header button.
  const canCreateOrder = (isProforma && invoice.status !== 'cancelled') || canConvertQuote
  // "Skicka till inkasso": an overdue, unpaid invoice with no open case (or
  // a delivered claim the provider offers to start), while the start entry
  // points are not hidden (lib/collections/invoice-entry.ts).
  const collectionCase = collection.data?.case ?? null
  // An open case sits at the top as a compact card; a closed or refused one further down.
  const collectionCaseOnTop = !!collectionCase && casePlacement(collectionCase) === 'top'
  const showCollectionItem =
    collectionEligible &&
    !!collection.data &&
    showSendToCollection({
      invoice,
      start: collection.data.availability.start,
      openCase: collectionCase,
      today: todayIsoStockholm(),
    })
  // What the Påminnelser card says about reminders when collections is in play.
  const collectionAside = collection.data
    ? remindersAside({ invoice, connection: collection.data.availability.connection, openCase: collectionCase })
    : null
  const collectionRemindersAside: string | null = collectionAside
    ? tCollections(collectionAside.key, collectionAside.key === 'reminders_batch' ? { days: collectionAside.days } : {})
    : null
  // "Skicka påminnelse": an owed invoice of our own past its due date, while
  // reminders exist at all and no collections provider or open case reminds
  // the customer already; the send decides the rest from fresh facts.
  const collectionsConnected = collection.data?.availability.connection?.state === 'active'
  const showReminderItem =
    !isInvoicer && REMINDERS_SENDING_ENABLED && !isSelfBilled && isInvoiceOverdue(invoice) && !collectionCaseOnTop && !collectionsConnected
  const showCustomerLossItem = customerLoss.view?.menuVisible === true
  const showRecoveryItem = customerLoss.view?.recovery?.available === true
  // Correcting the invoice's voucher (storno + rättelse) is a rare repair,
  // so it lives in the header menu rather than as a line in Detaljer.
  const showCorrectionItem = canWrite && doors.correctVoucher && !!invoice.journal_entry_id
  // A new due date on a sent invoice still owed (lib/invoices/due-date-change.ts,
  // which also refuses an open collection case and a sent Autogiro debit).
  const dueDateEditable = canWrite && !isInvoicer && isInvoiceOwed(invoice) && !collectionCaseOnTop
  const hasMenu =
    showCorrectionItem ||
    showCollectionItem ||
    showReminderItem ||
    showCustomerLossItem ||
    showRecoveryItem ||
    canCreateOrder ||
    (quoteDecisionInMenu && canDecideQuote) ||
    offersOwnPdf ||
    (isCopyable && canWrite) ||
    canCopyToCustomers ||
    showManualSendAlternative ||
    canResend ||
    (canCreateCreditNote && canWrite) ||
    canUncredit ||
    canBookAfterwards ||
    showPeppolActions ||
    mailboxActions.length > 0 ||
    showDestructive

  // Aggregated VAT per rate for the totals block. Shown when at least one
  // rate applies; a VAT-exempt company with a zero-VAT invoice shows no row.
  const vatRows = buildDetailVatRows({
    items: invoice.items,
    headerVatAmount: invoice.vat_amount,
    headerVatRate: invoice.vat_rate,
    vatRegistered: vatRegistered !== false,
  }).map((row) => ({
    key: row.key,
    label: row.rate ? t('vat_at_rate', { rate: row.rate }) : t('vat_label'),
    amount: row.amount,
  }))
  const { rounding } = amountToPay

  const lineSubInfo = (item: InvoiceItem) => (
    <>
      {itemHasAccrual(item) && (
        <AccrualLineInfo
          start={item.accrual_period_start!}
          end={item.accrual_period_end!}
          balanceAccount={item.accrual_balance_account}
          schedule={accrualSchedules.scheduleForItem(item.id)}
          canWrite={canWrite}
          onReplan={accrualSchedules.openReplan}
        />
      )}
      {item.deduction_type && (
        <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
          {deductionLineInfo(item)}
        </span>
      )}
    </>
  )

  const statusChips = (
    <>
      {status.exception ? (
        <Badge variant={status.variant}>{status.label}</Badge>
      ) : (
        <span className="text-sm text-muted-foreground">{status.label}</span>
      )}
      {hasAccruedItems && (
        <Badge variant="outline" className="gap-1">
          <CalendarDaysIcon className="h-3 w-3" />
          {t('badge_accrued')}
        </Badge>
      )}
    </>
  )

  // A copy and a payment confirmation go to the customer and the fixed copies.
  const noMailNotice = invoice.customer && (
    <NoMailDomainsNotice recipients={fixedInvoiceEmailRecipients(companySettings, invoice.customer)} customerId={invoice.customer.id} />
  )

  return (
    <div className="space-y-8 stagger-enter" onClickCapture={dropListMemoryOnClick}>
      {/* Header: serif title with one status element, a quiet meta line, and
          the next step on the right. Everything else lives in the ⋯ menu.
          The page-header hooks turn it into the top bar: the sidebar says
          where we are, so there is no back link, and the prev/next pager
          sits in the bar. */}
      <RecordHeader
        parent={{
          label: tInvoices(invoice.document_type === 'quote' ? 'title_quotes' : 'title'),
          href: listHref,
        }}
        title={title}
        mask
        // The invoice's own status; an open case's stage is the case card's one chip.
        status={statusChips}
        actions={<>
          <DetailPager
            contextKey={listContextKey(isQuote ? 'quotes' : 'invoices', company?.id)}
            basePath="/invoices"
            currentId={id}
            className="shrink-0"
          />
          {isEditableDraft && canWrite && (
            <Button size="toolbar" variant="outline" asChild>
              <Link href={`/invoices/${invoice.id}/edit`}>
                <PencilIcon className="mr-2 h-4 w-4" />
                {t('edit_draft')}
              </Link>
            </Button>
          )}
          {/* Review in the browser (#1190); the download lives in the menu. */}
          {offersOwnPdf && (
            <Button size="toolbar" variant="outline" onClick={() => previewPDF()}>
              <EyeIcon className="h-4 w-4" />
              {t('preview_pdf')}
            </Button>
          )}
          {/* crm#1131: a registration's invoice is the original on its
              verifikat. With several documents the page cannot tell which one
              that is; the lines section lists them all. */}
          {registrationDocuments?.length === 1 && (
            <DocumentViewButton
              documentId={registrationDocuments[0].id}
              label={t('registered_view_original')}
            />
          )}
          {isProforma && invoice.status !== 'cancelled' && (
            <Button size="toolbar"
              onClick={convertToInvoice}
              disabled={!canWrite}
              loading={isConverting}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {isConverting ? null : !canWrite ? (
                <LockClosedIcon className="h-4 w-4" />
              ) : (
                <DocumentTextIcon className="h-4 w-4" />
              )}
              {t('convert_to_invoice')}
            </Button>
          )}
          {canDecideQuote && quoteStatus !== 'accepted' && !quoteDecisionInMenu && (
            <Button size="toolbar"
              variant="outline"
              onClick={acceptQuote}
              disabled={isConverting || !canWrite}
              loading={isDeciding}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {!isDeciding && <CheckCircleIcon className="h-4 w-4" />}
              {t('quote_accept')}
            </Button>
          )}
          {canInvoiceQuote && !quoteDecisionInMenu && (
            <Button size="toolbar"
              onClick={startQuoteConvert}
              disabled={isDeciding || !canWrite}
              loading={isConverting}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {isConverting ? null : !canWrite ? (
                <LockClosedIcon className="h-4 w-4" />
              ) : (
                <DocumentTextIcon className="h-4 w-4" />
              )}
              {t(quoteInvoice ? 'quote_invoice_rest' : 'quote_create_invoice')}
            </Button>
          )}
          {draftSend && draftSendOptions.length > 0 && (
            <SplitButton
              key={draftSendKey}
              persistKey={DRAFT_SEND_SURFACE}
              initialModeKey={draftSend.face}
              options={draftSendOptions}
            />
          )}
          {isUnnumberedDraft && canIssueDraft && !sendCreatesInvoice && (
            <Button size="toolbar"
              onClick={openFinalizeDialog}
              disabled={isFinalizing || !canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {canWrite ? <DocumentTextIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('finalize_action')}
            </Button>
          )}
          {invoice.status === 'draft' && canIssueDraft && invoice.invoice_number && (
            preferredSendMode === 'email' ? (
              <Button size="toolbar"
                onClick={() => openSendDialog('email')}
                disabled={!canWrite}
                title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
              >
                {canWrite ? <PaperAirplaneIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
                {t(issuesByBooking ? 'send_via_email_and_book' : 'send_via_email')}
              </Button>
            ) : (
              <Button size="toolbar"
                onClick={() => openSendDialog('manual')}
                disabled={!canWrite}
                title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
              >
                {canWrite ? <PaperAirplaneIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
                {t(issuesByBooking ? 'mark_sent_and_book' : 'mark_as_sent')}
              </Button>
            )
          )}
          {creditNoteNeedsRepair && (
            <Button size="toolbar"
              onClick={() => openSendDialog('manual')}
              disabled={!canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {canWrite ? <ExclamationTriangleIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('complete_credit_bookkeeping')}
            </Button>
          )}
          {isDeliveryNote && invoice.status === 'draft' && (
            <Button size="toolbar"
              onClick={() => updateStatus('sent')}
              disabled={!canWrite}
              loading={isUpdating}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {isUpdating ? null : canWrite ? (
                <PaperAirplaneIcon className="h-4 w-4" />
              ) : (
                <LockClosedIcon className="h-4 w-4" />
              )}
              {t('mark_as_sent')}
            </Button>
          )}
          {/* partially_paid included (#1717): completes a stuck partial, e.g.
              a sub-krona öresavrundning remaining, via the same dialog. */}
          {doors.markPaid && isOwedInvoiceStatus(invoice.status) && isRealInvoice && !isCreditNote && (
            <Button size="toolbar"
              onClick={() => setShowPaymentDialog(true)}
              disabled={isUpdating || !canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {canWrite ? <CheckCircleIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('mark_as_paid')}
            </Button>
          )}
          {doors.markPaid && refundPlan?.ok && (
            <Button size="toolbar"
              onClick={() => setShowRefundDialog(true)}
              disabled={isUpdating || !canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              {canWrite ? <BanknotesIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
              {t('record_refund')}
            </Button>
          )}

          {hasMenu && (
            <WithCorrection
              journalEntryId={showCorrectionItem ? (invoice.journal_entry_id ?? null) : null}
              onCorrected={fetchInvoice}
            >
              {(correction) => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-toolbar"
                      aria-label={tCommon('more_options')}
                      data-topbar-overflow-host=""
                      loading={isDownloading || isDownloadingPeppol || isPreparingPeppol || isCreatingOrder || correction?.isLoading}
                    >
                      {isDownloading || isDownloadingPeppol || isPreparingPeppol || isCreatingOrder || correction?.isLoading ? null : (
                        <EllipsisHorizontalIcon className="h-4 w-4" />
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[240px]">
                    {/* On a phone the bar's other actions are listed here first. */}
                    <PageHeaderOverflowItems />
                    {/* PH 244: the page's actions live in this menu, so booking a
                        sent invoice is here too, not only on the Bokföring row. */}
                    {canBookAfterwards && (
                      <>
                        <DropdownMenuItem onSelect={openBookConfirm} disabled={isUpdating}>
                          <DocumentCheckIcon className="h-4 w-4" />
                          {t('book_action')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    )}
                    {/* An unsent quote's decisions (crm#1202): reachable for a yes
                        given another way, confirmed before anything is recorded. */}
                    {quoteDecisionInMenu && canDecideQuote && quoteStatus !== 'accepted' && (
                      <DropdownMenuItem
                        onSelect={acceptQuote}
                        disabled={isDeciding || isConverting || !canWrite}
                      >
                        <CheckCircleIcon className="h-4 w-4" />
                        {t('quote_accept')}
                      </DropdownMenuItem>
                    )}
                    {quoteDecisionInMenu && canConvertQuote && (
                      <DropdownMenuItem
                        onSelect={startQuoteConvert}
                        disabled={isDeciding || isConverting || !canWrite}
                      >
                        <DocumentTextIcon className="h-4 w-4" />
                        {t('quote_create_invoice')}
                      </DropdownMenuItem>
                    )}
                    {quoteDecisionInMenu && canDecideQuote && !canCreateOrder && <DropdownMenuSeparator />}
                    {canCreateOrder && (
                      <>
                        <DropdownMenuItem
                          onSelect={() => void (isQuote ? startQuoteOrder() : convertToOrder())}
                          disabled={isCreatingOrder || isConverting || isDeciding || !canWrite}
                        >
                          <ClipboardDocumentListIcon className="h-4 w-4" />
                          {t('create_order')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    )}
                    {canPartInvoiceQuote && (
                      <>
                        <DropdownMenuItem
                          onSelect={() => setShowQuotePartDialog(true)}
                          disabled={isConverting || isDeciding || !canWrite}
                        >
                          <DocumentTextIcon className="h-4 w-4" />
                          {t('quote_create_part')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    )}
                    {offersOwnPdf && (
                      <DropdownMenuItem onSelect={() => void downloadPDF()} disabled={isDownloading}>
                        <ArrowDownTrayIcon className="h-4 w-4" />
                        {t('download_pdf')}
                      </DropdownMenuItem>
                    )}
                    {isCopyable && canWrite && (
                      <DropdownMenuItem asChild>
                        <Link href={newEditorHref({ copyFromId: invoice.id })}>
                          <Square2StackIcon className="h-4 w-4" />
                          {t('copy_invoice')}
                        </Link>
                      </DropdownMenuItem>
                    )}
                    {canCopyToCustomers && (
                      <DropdownMenuItem onSelect={() => setShowCopyToCustomers(true)}>
                        <UsersIcon className="h-4 w-4" />
                        {t('copy_to_customers')}
                      </DropdownMenuItem>
                    )}
                    {/* The header offers "Skicka via e-post" as the next step; the
                        manual path stays reachable for invoices sent another way. */}
                    {showManualSendAlternative && (
                      <DropdownMenuItem
                        onSelect={() => openSendDialog('manual')}
                        disabled={!canWrite}
                        className="items-start"
                      >
                        <PaperAirplaneIcon className="mt-0.5 h-4 w-4" />
                        <span className="min-w-0">
                          <span className="block">{t(booksOnIssue ? 'mark_sent_and_book' : 'mark_as_sent')}</span>
                          <span className="block text-xs leading-snug text-muted-foreground">
                            {t('send_manual_hint_with_email')}
                          </span>
                        </span>
                      </DropdownMenuItem>
                    )}
                    {/* With the month's free emails sent the item says so and
                        leads to the plan, instead of a dead entry with the
                        normal hint. */}
                    {canResend &&
                      (canWrite && customerHasEmail && !canEmail ? (
                        <DropdownMenuItem asChild className="items-start">
                          <Link href="/settings/billing">
                            <EnvelopeIcon className="mt-0.5 h-4 w-4" />
                            <span className="min-w-0">
                              <span className="block">{t(resendFresh ? 'resend_fresh_action' : 'resend_action')}</span>
                              <span className="block text-xs leading-snug text-muted-foreground">
                                {tShell('email_block_free_emails_sent')} {t('email_plan_link')}
                              </span>
                            </span>
                          </Link>
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem
                          onSelect={() => setShowResendDialog(true)}
                          disabled={!canWrite || !customerHasEmail || !canEmail}
                          className="items-start"
                        >
                          <EnvelopeIcon className="mt-0.5 h-4 w-4" />
                          <span className="min-w-0">
                            <span className="block">{t(resendFresh ? 'resend_fresh_action' : 'resend_action')}</span>
                            <span className="block text-xs leading-snug text-muted-foreground">
                              {customerHasEmail
                                ? t(resendFirst ? 'resend_first_hint' : resendFresh ? 'resend_fresh_hint' : 'resend_hint')
                                : t('resend_no_email')}
                            </span>
                          </span>
                        </DropdownMenuItem>
                      ))}
                    {canCreateCreditNote && canWrite && (
                      <DropdownMenuItem asChild>
                        <Link href={`/invoices/${invoice.id}/credit`}>
                          <DocumentTextIcon className="h-4 w-4" />
                          {t('create_credit_note')}
                        </Link>
                      </DropdownMenuItem>
                    )}
                    {canUncredit && (
                      <DropdownMenuItem onSelect={() => setShowUncreditDialog(true)} className="items-start">
                        <ArrowUturnLeftIcon className="mt-0.5 h-4 w-4" />
                        <span className="min-w-0">
                          <span className="block">{t('uncredit_menu_item')}</span>
                          <span className="block text-xs leading-snug text-muted-foreground">
                            {t('uncredit_menu_hint')}
                          </span>
                        </span>
                      </DropdownMenuItem>
                    )}
                    {correction && (
                      <DropdownMenuItem onSelect={correction.open} disabled={correction.isLoading}>
                        <PencilIcon className="h-4 w-4" />
                        {correction.isLoading ? t('correction_loading') : t('correction_menu_item')}
                      </DropdownMenuItem>
                    )}
                    {showCollectionItem && (
                      <DropdownMenuItem onSelect={() => setShowCollectionDialog(true)} disabled={!canWrite}>
                        <ScaleIcon className="h-4 w-4" />
                        {tCollections('menu_send')}
                      </DropdownMenuItem>
                    )}
                    {showReminderItem && (
                      <DropdownMenuItem onSelect={() => setShowReminderDialog(true)} disabled={!canWrite}>
                        <BellAlertIcon className="h-4 w-4" />
                        {tReminders('invoice_action')}
                      </DropdownMenuItem>
                    )}
                    {showCustomerLossItem && (
                      <DropdownMenuItem onSelect={() => setShowLossDialog(true)} disabled={!canWrite}>
                        <BanknotesIcon className="h-4 w-4" />
                        {tLoss('menu')}
                      </DropdownMenuItem>
                    )}
                    {showRecoveryItem && (
                      <DropdownMenuItem onSelect={() => setShowRecoveryDialog(true)} disabled={!canWrite}>
                        <BanknotesIcon className="h-4 w-4" />
                        {tLoss('recovery_menu')}
                      </DropdownMenuItem>
                    )}
                    {showPeppolActions && (
                      <>
                        <DropdownMenuSeparator />
                        {invoice.invoice_number || invoice.status !== 'draft' ? (
                          <DropdownMenuItem
                            onSelect={() => void downloadPeppolXml()}
                            disabled={isDownloadingPeppol || !invoice.invoice_number}
                          >
                            <ArrowDownTrayIcon className="h-4 w-4" />
                            {t('download_peppol_xml')}
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            onSelect={() => void downloadPeppolXml()}
                            disabled={isDownloadingPeppol}
                            className="items-start"
                          >
                            <DocumentTextIcon className="mt-0.5 h-4 w-4" />
                            <span className="min-w-0">
                              <span className="block">{t('preview_peppol_xml')}</span>
                              <span className="block text-xs leading-snug text-muted-foreground">
                                {t('preview_peppol_xml_hint')}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          onSelect={() => void preparePeppolDelivery()}
                          disabled={isPreparingPeppol || !canWrite || !invoice.invoice_number}
                        >
                          <DocumentCheckIcon className="h-4 w-4" />
                          {t('prepare_peppol_delivery')}
                        </DropdownMenuItem>
                        {peppolTransportAvailable && peppolSendGranted && peppolSendsLeft ? (
                          <DropdownMenuItem
                            onSelect={() => setShowPeppolSendDialog(true)}
                            disabled={isSendingPeppol || !canWrite || !canSendPeppol}
                          >
                            <PaperAirplaneIcon className="h-4 w-4" />
                            {t('send_via_peppol')}
                          </DropdownMenuItem>
                        ) : peppolTransportAvailable ? (
                          <DropdownMenuItem disabled className="items-start">
                            <PaperAirplaneIcon className="mt-0.5 h-4 w-4" />
                            <span className="min-w-0">
                              <span className="block">{t('send_via_peppol')}</span>
                              <span className="block text-xs leading-snug text-muted-foreground">
                                {peppolSendGranted ? t('peppol_send_limit_reached') : t('peppol_access_required')}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem disabled className="items-start">
                            <PaperAirplaneIcon className="mt-0.5 h-4 w-4" />
                            <span className="min-w-0">
                              <span className="block">{t('send_via_peppol')}</span>
                              <span className="block text-xs leading-snug text-muted-foreground">
                                {t('peppol_provider_required')}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        )}
                      </>
                    )}
                    {mailboxActions.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        {mailboxActions.map((action) => {
                          const label = t('send_via_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[action.provider] })
                          return action.blockedBy ? (
                            // A disabled item takes no hover, so it says why on itself.
                            <DropdownMenuItem key={action.provider} disabled className="items-start">
                              <PaperAirplaneIcon className="mt-0.5 h-4 w-4" />
                              <span className="min-w-0">
                                <span className="block">{label}</span>
                                <span className="block text-xs leading-snug text-muted-foreground">
                                  {t(MAILBOX_BLOCK_KEYS[action.blockedBy])}
                                </span>
                              </span>
                            </DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem
                              key={action.provider}
                              onSelect={() => setMailboxConfirmProvider(action.provider)}
                              disabled={isSendingMailbox || !canWrite}
                            >
                              <PaperAirplaneIcon className="h-4 w-4" />
                              {label}
                            </DropdownMenuItem>
                          )
                        })}
                      </>
                    )}
                    {canDecideQuote && quoteStatus !== 'declined' && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onSelect={() => void setQuoteDecision('declined')}
                          disabled={isDeciding || isConverting || !canWrite}
                        >
                          <XCircleIcon className="h-4 w-4" />
                          {t('quote_decline')}
                        </DropdownMenuItem>
                      </>
                    )}
                    {showDestructive && (
                      <>
                        <DropdownMenuSeparator />
                        {isProforma || isQuote ? (
                          <DropdownMenuItem
                            // A cancelled quote is done with: back to Offerter,
                            // the way deleting a draft returns to its list.
                            onSelect={() =>
                              void updateStatus('cancelled').then((ok) => {
                                if (ok && isQuote) router.push(listHref)
                              })
                            }
                            disabled={isUpdating || !canWrite}
                            className="text-destructive focus:text-destructive"
                          >
                            <XCircleIcon className="h-4 w-4" />
                            {t('cancel_action')}
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            onSelect={() => setShowDeleteDialog(true)}
                            disabled={isDeleting || !canWrite}
                            className="text-destructive focus:text-destructive"
                          >
                            <TrashIcon className="h-4 w-4" />
                            {isUnnumberedDraft
                              ? t('remove_action')
                              : t(invoice.credited_invoice_id ? 'remove_credit_draft' : 'delete_draft')}
                          </DropdownMenuItem>
                        )}
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </WithCorrection>
          )}
        </>}
      />

      {loadFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchInvoice() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {peppolRefusal && !showPeppolSendDialog && (
        <AttnLine
          action={isEditableDraft && canWrite
            ? { label: t('edit_draft'), href: `/invoices/${invoice.id}/edit` }
            : undefined}
        >
          <span className="font-medium">{t('peppol_send_failed_title')}.</span>{' '}
          <span data-ph-mask="">{peppolRefusal}</span>
        </AttnLine>
      )}

      {/* Inkasso lives on the invoice: an open case as a compact card under
          the header, else, on an owed invoice past its due date, the overdue
          banner with its one send button. Neither renders while collections
          is hidden and nothing is open (lib/collections/overdue-banner.ts). */}
      {collectionCase && collection.data && collectionCaseOnTop ? (
        <CollectionCaseCard
          placement="top"
          invoiceId={invoice.id}
          view={collectionCase}
          availability={collection.data.availability}
          withdrawFee={collection.data.withdrawFee}
          invoiceStatus={invoice.status}
          canWrite={canWrite}
          onChanged={collection.setCase}
          onRefresh={collection.reload}
          onOpenHandover={() => setShowCollectionDialog(true)}
        />
      ) : (
        collectionEligible &&
        collection.data && (
          <OverdueCollectionBanner
            invoiceId={invoice.id}
            invoice={invoice}
            availability={collection.data.availability}
            openCase={collectionCase}
            canWrite={canWrite}
            canManage={companyRole === 'owner' || companyRole === 'admin'}
            today={todayIsoStockholm()}
            refreshKey={collectionCheckKey}
            batchItem={batchItemFor(collectionsRun.run?.items, invoice.id)}
            onSend={() => setShowCollectionDialog(true)}
          />
        )
      )}

      {/* Why the VAT treatment is what it is (#2749, #2558): the page's one
          ochre sentence, with the VIES check inline. Drafts only: an issued
          invoice is what it is. A non-momsregistrerad seller charges nothing
          and has nothing to explain, and one made under a VAT registration
          in another country carries no Swedish VAT. After a successful check
          the invoice is refetched so the sentence flips to what the lines
          still carry. */}
      {showPayeePanel && (
        <div id={PAYMENT_DETAILS_PANEL_ID} className="print:hidden">
          <InvoicePaymentDetailsPanel
            currency={invoice.currency}
            canEditCompany={companyRole === 'owner' || companyRole === 'admin'}
            collapsed
            formOpen={payeeFixFor !== null}
            onSaved={handlePaymentDetailsSaved}
            savedAction={
              payeeFixFor === 'preview'
                ? { label: tPaymentDetails('preview'), onClick: () => previewPDF({ asDraft: true }) }
                : undefined
            }
          />
        </div>
      )}

      {isEditableDraft && vatRegistered !== false && customer && !invoice.vat_registration_id && (
        <VatTreatmentNotice
          customer={customer}
          lineVatRates={invoice.items
            .filter((item) => item.line_type !== 'text')
            .map((item) => item.vat_rate ?? 0)}
          onValidated={canWrite ? () => void fetchInvoice() : undefined}
          editHref={canWrite ? `/invoices/${invoice.id}/edit` : undefined}
          // One ochre sentence per page: a failed refresh, a Peppol delivery
          // or missing payment details holds it.
          tone={peppolAttention || loadFailed || showPayeePanel ? 'muted' : 'attn'}
        />
      )}

      {/* The latest Peppol delivery, when it needs the user: the operator's
          own reason (status_detail, never adapter text) and the ways on. */}
      {!loadFailed && peppolAttention === 'failed' && latestPeppolDelivery && (
        <AttnLine
          action={canWrite && canSendPeppol
            ? { label: t('peppol_failed_resend_action'), onClick: () => setShowPeppolSendDialog(true) }
            : undefined}
          trailing={peppolOtherWay && (
            <>
              {' '}
              <button
                type="button"
                onClick={peppolOtherWay.onClick}
                className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground"
              >
                {peppolOtherWay.label}
              </button>
            </>
          )}
        >
          {latestPeppolDelivery.status_detail
            ? t.rich('peppol_failed_attn', {
                reason: latestPeppolDelivery.status_detail,
                // data-ph-mask: the operator's reason can quote the invoice number
                mask: (chunks) => <span data-ph-mask="">{chunks}</span>,
              })
            : t('peppol_failed_attn_no_reason')}
        </AttnLine>
      )}
      {!loadFailed && peppolAttention === 'unconfirmed' && <AttnLine>{t('peppol_unconfirmed_attn')}</AttnLine>}
      {!loadFailed && peppolAttention === 'unreported' && <AttnLine>{t('peppol_unreported_attn')}</AttnLine>}

      {/* The latest email, when the provider reported it did not arrive: the
          address it went to (masked to the domain, as the delivery history
          shows it to every member) and the ways on. Skicka igen sends to the
          customer's address as it is now. */}
      {!loadFailed && emailAttention && (
        <AttnLine
          action={canResend && canWrite && customerHasEmail && canEmail
            ? { label: t('resend_action'), onClick: () => setShowResendDialog(true) }
            : undefined}
          trailing={customer && (
            <>
              {' '}
              <Link
                href={`/customers/${customer.id}`}
                className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground print:hidden"
              >
                {t('email_failed_customer_action')}
              </Link>
            </>
          )}
        >
          {t.rich(`email_${emailAttention.status}_attn`, {
            addresses: emailAttention.addresses.join(', '),
            // data-ph-mask: the domain the invoice went to
            mask: (chunks) => <span data-ph-mask="">{chunks}</span>,
          })}
        </AttnLine>
      )}
      {!loadFailed && emailNeverLeft && (
        <AttnLine
          action={canWrite && customerHasEmail && canEmail
            ? { label: t('resend_fresh_action'), onClick: () => setShowResendDialog(true) }
            : undefined}
        >
          {t('email_never_left_attn')}
        </AttnLine>
      )}

      {/* Record head (V7 Försäljning): who the document is for and what it
          comes to; the number and the status are the top bar's. */}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2" data-ph-mask="">
        <div className="min-w-0">
          <h2 className="truncate text-xl text-strong">{customer?.name ?? title}</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">{metaParts.slice(customer?.name ? 1 : 0).join(' · ')}</p>
        </div>
        <p className="font-display text-3xl tabular-nums">{formatCurrency(rounding.displayed, invoice.currency)}</p>
      </div>

      {/* The document and its lines on the left; who it is for, the facts,
          payment, reminders and delivery in a capped column on the right
          (label-value rows do not stretch across the panel). One column
          below xl. */}
      <div className="grid gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-8">
          {/* The file the customer received, shown as the file itself. Only
              the archived delivery is shown this way: a re-render is another
              document (lib/invoices/invoice-pdf-source.ts) and keeps its own
              door, Förhandsgranska, with the draft and archive prompts. */}
          {sentDocument && <InvoiceSentDocument url={sentDocument.url} label={title} openLabel={t('preview_pdf')} />}

          {/* Invoice lines: the list-page table idiom straight on the panel, with
              the totals as a right-aligned block and the amount due in the serif. */}
          <DetailSection kicker={t('items_card_title')}>
            {registeredFromBooks ? (
              // crm#1131: no lines to list. Say why, and lead to the original: the
              // verifikat that booked the invoice and the documents attached to it.
              <div className="space-y-1 py-2 text-sm text-muted-foreground">
                <p>
                  {registrationVoucher?.label
                    ? t.rich('registered_note', {
                        voucher: registrationVoucher.label,
                        link: registrationVoucherLink,
                      })
                    : t.rich('registered_note_unnamed', { link: registrationVoucherLink })}
                </p>
                {registrationDocuments && registrationDocuments.length > 0 && (
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span>{t('registered_original_label')}</span>
                    {registrationDocuments.map((doc) => (
                      <a
                        key={doc.id}
                        href={`/api/documents/${doc.id}/inline`}
                        target="_blank"
                        rel="noreferrer"
                        className={cn(ROW_ACTION_CLASS, 'inline-flex max-w-full items-center gap-1 text-foreground')}
                      >
                        <span className="truncate">{doc.file_name}</span>
                        <ArrowTopRightOnSquareIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
                      </a>
                    ))}
                  </div>
                )}
                {registrationDocuments?.length === 0 && <p>{t('registered_original_missing')}</p>}
              </div>
            ) : (
              <>
                <table className="hidden w-full border-collapse text-[13px] sm:table">
                  <thead>
                    <tr>
                      <th className={cn(TH_CLASS, 'pl-0')}>{t('th_description')}</th>
                      <th className={cn(TH_CLASS, 'text-right')}>{t('th_quantity')}</th>
                      <th className={TH_CLASS}>{t('th_unit')}</th>
                      <th className={cn(TH_CLASS, 'text-right')}>{t('th_unit_price')}</th>
                      <th className={cn(TH_CLASS, 'pr-0 text-right')}>{t('th_amount')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.items.map((item) =>
                      isTextLikeLine(item) ? (
                        <tr key={item.id}>
                          <td colSpan={5} className={cn(TD_CLASS, 'whitespace-pre-line pl-0 pr-0 text-muted-foreground')}>
                            {item.description || ' '}
                          </td>
                        </tr>
                      ) : (
                        <tr key={item.id}>
                          <td className={cn(TD_CLASS, 'whitespace-pre-line pl-0')}>
                            {item.description}
                            {lineSubInfo(item)}
                          </td>
                          <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{item.quantity}</td>
                          <td className={cn(TD_CLASS, 'text-muted-foreground')}>{item.unit}</td>
                          <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                            {formatRowAmount(item.unit_price, invoice.currency)}
                          </td>
                          <td className={cn(TD_CLASS, 'pr-0 text-right tabular-nums')}>
                            {formatRowAmount(item.line_total, invoice.currency)}
                          </td>
                        </tr>
                      )
                    )}
                  </tbody>
                </table>

                {/* Mobile: one flat row per line, no numeric columns to cram. */}
                <div className="divide-y-hairline text-sm sm:hidden">
                  {invoice.items.map((item) =>
                    isTextLikeLine(item) ? (
                      <p key={item.id} className="whitespace-pre-line py-3 text-muted-foreground">{item.description || ' '}</p>
                    ) : (
                      <div key={item.id} className="flex items-start justify-between gap-4 py-3">
                        <div className="min-w-0">
                          <p className="whitespace-pre-line">{item.description}</p>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {item.quantity} {item.unit} × {formatCurrency(item.unit_price, invoice.currency)}
                          </p>
                          {lineSubInfo(item)}
                        </div>
                        <span className="shrink-0 tabular-nums">
                          {formatCurrency(item.line_total, invoice.currency)}
                        </span>
                      </div>
                    )
                  )}
                </div>
              </>
            )}

            <div className="ml-auto mt-4 w-full max-w-xs space-y-1 text-sm tabular-nums">
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground">{t('subtotal')}</span>
                <span>{formatCurrency(invoice.subtotal, invoice.currency)}</span>
              </div>
              {vatRows.map((row) => (
                <div key={row.key} className="flex justify-between gap-4">
                  <span className="text-muted-foreground">{row.label}</span>
                  <span>{formatCurrency(row.amount, invoice.currency)}</span>
                </div>
              ))}
              {rounding.applies && (
                <div className="flex justify-between gap-4">
                  <span className="text-muted-foreground">{t('ore_rounding')}</span>
                  <span>{formatCurrency(rounding.roundingDelta, 'SEK')}</span>
                </div>
              )}
              {/* ROT/RUT (fakturamodellen): the invoice total stands, the
                  deduction is shown as a reduction and the headline becomes what
                  the customer actually pays, exactly as on the PDF and in the
                  invoice email. */}
              {showDeduction ? (
                <>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">{t('total')}</span>
                    <span>{formatCurrency(rounding.displayed, invoice.currency)}</span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">{deductionRowLabel}</span>
                    <span>{formatCurrency(-Math.abs(invoice.deduction_total ?? 0), invoice.currency)}</span>
                  </div>
                  {/* Skatteverket refused (part of) the deduction and the reclaim
                      voucher moved it back onto the customer: the printed
                      deduction stands, the refused share is the customer's again. */}
                  {(invoice.deduction_reclaimed_total ?? 0) > 0 && (
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">{t('deduction_reclaimed_row')}</span>
                      <span>{formatCurrency(Math.abs(invoice.deduction_reclaimed_total ?? 0), invoice.currency)}</span>
                    </div>
                  )}
                  <div className="flex items-baseline justify-between gap-4 border-t-hairline pt-2">
                    <span>{t('amount_to_pay')}</span>
                    <span className="font-display text-xl">
                      {formatCurrency(
                        roundOre(amountToPay.toPay + Math.abs(invoice.deduction_reclaimed_total ?? 0)),
                        invoice.currency,
                      )}
                    </span>
                  </div>
                </>
              ) : (
                <div className="flex items-baseline justify-between gap-4 border-t-hairline pt-2">
                  <span>{t('total')}</span>
                  <span className="font-display text-xl">{formatCurrency(rounding.displayed, invoice.currency)}</span>
                </div>
              )}
              {invoice.currency !== 'SEK' && invoice.total_sek && (
                <div className="flex justify-between gap-4 text-muted-foreground">
                  <span>{t('in_sek', { rate: invoice.exchange_rate ?? 1 })}</span>
                  <span>{formatCurrency(invoice.total_sek)}</span>
                </div>
              )}
            </div>
          </DetailSection>

          {(invoice.notes || invoice.reverse_charge_text) && (
            <DetailSection kicker={t('notes_card_title')}>
              {invoice.reverse_charge_text && (
                <DefRow label={t('reverse_charge_label')}>
                  <span className="text-muted-foreground">{invoice.reverse_charge_text}</span>
                </DefRow>
              )}
              {invoice.notes && (
                <p className="py-2 text-sm text-muted-foreground whitespace-pre-wrap">{invoice.notes}</p>
              )}
            </DetailSection>
          )}

          {/* Underlag (accounted#42): the documents the invoice rests on, in
              every state, since the question usually comes after it went out. */}
          {isRealInvoice && !isInvoicer && (
            <InvoiceUnderlagSection
              invoiceId={invoice.id}
              canWrite={canWrite}
              selfBilled={isSelfBilled}
              selfBilledVoucher={selfBilledDocumentVoucherId(invoice, { creditNoteStands: creditNote !== null }) !== null}
            />
          )}
        </div>
        <div className="min-w-0 space-y-8">
          {/* Kund and Detaljer: who it is for, then the facts. */}
          <div className="space-y-8">
            <DetailSection kicker={t('customer_card_title')}>
              {customer ? (
                <>
                  <DefRow label={t('def_customer')}>
                    <Link href={`/customers/${customer.id}`} className="hover:underline">
                      {customer.name}
                    </Link>
                  </DefRow>
                  {customer.customer_type !== 'individual' && customer.org_number && (
                    <DefRow label={t('def_org_number')}>
                      <span className="tabular-nums">{customer.org_number}</span>
                    </DefRow>
                  )}
                  {customer.customer_type !== 'individual' && customer.vat_number && (
                    <DefRow label={t('def_vat_number')}>{customer.vat_number}</DefRow>
                  )}
                  <DefRow label={t('def_email')}>
                    {customer.email ? (
                      <a href={`mailto:${customer.email}`} className="break-all hover:underline">
                        {customer.email}
                      </a>
                    ) : (
                      <DefEmpty />
                    )}
                  </DefRow>
                  {customer.phone && <DefRow label={t('def_phone')}>{customer.phone}</DefRow>}
                  <DefRow label={t('def_address')}>
                    {customer.address_line1 || customer.city ? (
                      <div>
                        {customer.address_line1 && <p>{customer.address_line1}</p>}
                        {customer.address_line2 && <p>{customer.address_line2}</p>}
                        <p>
                          {postalPlaceLine(customer)}
                          {customer.country && customer.country !== 'SE' && `, ${getCountryName(customer.country, locale === 'en' ? 'en' : 'sv')}`}
                        </p>
                      </div>
                    ) : (
                      <DefEmpty />
                    )}
                  </DefRow>
                </>
              ) : (
                // The customer was deleted while the invoice pointed at it
                // (crm#263): say so instead of failing the whole page.
                <DefRow label={t('def_customer')}>
                  <span className="text-muted-foreground">{t('customer_deleted')}</span>
                </DefRow>
              )}
              {invoice.your_reference && (
                <DefRow label={t('your_reference_label')}>
                  {invoice.your_reference.split(',').map((ref) => ref.trim()).join(', ')}
                </DefRow>
              )}
              {invoice.invoice_marking?.trim() && (
                <DefRow label={t('invoice_marking_label')}>{invoice.invoice_marking.trim()}</DefRow>
              )}
            </DetailSection>

            <DetailSection kicker={t('details_card_title')}>
              {isSelfBilled && (
                <DefRow label={t('external_number_label')}>
                  {invoiceDisplayNumber(invoice as Invoice)}
                </DefRow>
              )}
              {isSelfBilled && (invoice as Invoice).self_billing_agreement_ref && (
                <DefRow label={t('agreement_ref_label')}>
                  {(invoice as Invoice).self_billing_agreement_ref}
                </DefRow>
              )}
              <DefRow label={t('invoice_date_label')}>
                <span className="tabular-nums">{formatDate(invoice.invoice_date)}</span>
              </DefRow>
              {isQuote ? (
                <DefRow label={t('valid_until_label')}>
                  <span className="tabular-nums">{formatDate(invoice.valid_until ?? invoice.due_date)}</span>
                </DefRow>
              ) : (
                <DefRow label={t('due_date_label')}>
                  <InvoiceDueDate
                    invoice={invoice}
                    editable={dueDateEditable}
                    showHistory={!isInvoicer && invoice.status !== 'draft'}
                    actionClassName={ROW_ACTION_CLASS}
                    onSaved={() => void fetchInvoice()}
                  />
                </DefRow>
              )}
              {/* Debited by Autogiro (frozen at issue): the invoice told the customer so. */}
              {(invoice as Invoice).autogiro_payer_number && !isQuote && (
                <DefRow label={t('autogiro_label')}>
                  <Link href="/invoices/autogiro" className="hover:underline">
                    {t('autogiro_value', { payer: (invoice as Invoice).autogiro_payer_number ?? '' })}
                  </Link>
                </DefRow>
              )}
              {/* SEK and domestic 25 % are the norm; the rows show only when the
                  invoice deviates (the totals block carries the VAT either way). */}
              {!isLedgerCurrency(invoice.currency) && (
                <DefRow label={t('currency_label')}>{invoice.currency}</DefRow>
              )}
              {invoice.vat_registration_id && (
                <DefRow label={tForm('vat_registration_label')}>
                  <span className="tabular-nums">
                    {[vatRegistrationCountry && getCountryName(vatRegistrationCountry, locale === 'en' ? 'en' : 'sv'), invoice.seller_vat_number]
                      .filter(Boolean)
                      .join(', ')}
                  </span>
                </DefRow>
              )}
              {invoice.vat_treatment && invoice.vat_treatment !== 'standard_25' && (
                <DefRow label={t('vat_treatment_label')}>
                  {vatRegistrationSale
                    ? vatPurposeLabel({ purpose: vatRegistrationSale, rate: null })
                    : getVatTreatmentLabel(invoice.vat_treatment)}
                </DefRow>
              )}
              {invoice.vat_registration_id && invoice.delivery_country && (
                <DefRow label={tForm('goods_destination_label')}>
                  {getCountryName(invoice.delivery_country, locale === 'en' ? 'en' : 'sv')}
                </DefRow>
              )}
              {invoice.our_reference && (
                <DefRow label={t('our_reference_label')}>
                  {invoice.our_reference.split(',').map((ref) => ref.trim()).join(', ')}
                </DefRow>
              )}

              {/* ROT/RUT (fakturamodellen): the underlag Skatteverket needs and
                  where the begäran om utbetalning stands, as plain rows. The
                  amounts live in the totals block; nothing is repeated here. */}
              {showDeduction && (
                <>
                  <DefRow label={t(invoice.deduction_buyers?.length ? 'deduction_buyers_label' : 'deduction_personnummer_label')}>
                    {deductionBuyers ? (
                      <ul className="space-y-1">
                        {deductionBuyers.map((buyer) => (
                          <li key={buyer.id} className="tabular-nums" data-ph-mask="">
                            {buyer.name}
                            <span className="text-muted-foreground">
                              {' · '}{buyer.personnummer_masked ?? t('deduction_personnummer_unreadable')}
                            </span>
                            {buyer.amount !== null && <>{' · '}{formatCurrency(buyer.amount, invoice.currency)}</>}
                          </li>
                        ))}
                      </ul>
                    ) : deductionPersonnummerMasked ? (
                      <span className="tabular-nums">{deductionPersonnummerMasked}</span>
                    ) : !invoice.deduction_personnummer_last4 && !invoice.deduction_buyers?.length ? (
                      <span className="text-attn">{t('deduction_personnummer_missing')}</span>
                    ) : deductionPersonnummerMasked === undefined ? (
                      // Stored; the mask is still on its way from the server.
                      // Never print the last four digits meanwhile.
                      <Skeleton className="h-4 w-24" />
                    ) : (
                      // Stored but the server could not read it back.
                      <span className="text-muted-foreground">{t('deduction_personnummer_unreadable')}</span>
                    )}
                  </DefRow>
                  {(hasRot || hasGronTeknik) && (
                    <DefRow label={t('deduction_property_label')}>
                      {rotHousing ? (
                        <span>
                          {rotHousing}
                          {rotApartment && (
                            <span className="text-muted-foreground tabular-nums">
                              {' · '}{t('deduction_apartment_value', { number: rotApartment })}
                            </span>
                          )}
                        </span>
                      ) : rotBrf ? (
                        <span>
                          {t('deduction_brf_value', { org: rotBrf })}
                          {rotApartment && (
                            <span className="text-muted-foreground tabular-nums">
                              {' · '}{t('deduction_apartment_value', { number: rotApartment })}
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="text-attn">{t('deduction_housing_missing')}</span>
                      )}
                    </DefRow>
                  )}
                  <DefRow label={t('deduction_status_label')}>
                    {payoutRequests.length === 0 ? (
                      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="text-muted-foreground">{t('deduction_claim_none')}</span>
                        {skvClaimable && (
                          // Opens the file list of its own kind, on this invoice's row.
                          <Link
                            href={`/invoices/rot-rut?new=1&type=${hasGronTeknik ? 'gron_teknik' : hasRot ? 'rot' : 'rut'}&invoice=${invoice.id}`}
                            className={cn(ROW_ACTION_CLASS, 'whitespace-nowrap')}
                          >
                            {t('deduction_claim_cta')}
                          </Link>
                        )}
                      </span>
                    ) : (
                      <span className="flex flex-col gap-1 tabular-nums">
                        {payoutRequests.map((req) => (
                          <span key={req.id}>
                            {tInvoices(`rot_rut_status_${req.status}`)}
                            {' '}
                            {formatDate(req.decided_at ?? req.submitted_at ?? req.created_at)}
                            {req.decided_amount !== null &&
                              ` · ${formatCurrency(req.decided_amount, invoice.currency)}`}
                          </span>
                        ))}
                      </span>
                    )}
                  </DefRow>
                </>
              )}

              {awaitsBooking && (
                <DefRow label={t('bookkeeping_label')}>
                  <span className="flex flex-wrap items-center gap-3">
                    <span className="text-muted-foreground">
                      {t(deferInvoiceBooking ? 'not_booked_yet_deferred' : 'not_booked_yet')}
                    </span>
                    {canBookAfterwards && (
                      <Button variant="outline" className="-my-1" onClick={openBookConfirm} loading={isUpdating}>
                        {t('book_action')}
                      </Button>
                    )}
                    {canWrite && !isInvoicer && invoice.invoice_number && !hasAccruedItems && isLedgerCurrency(invoice.currency) && (
                      <Button variant="ghost" className="-my-1" onClick={() => setShowLinkBooked(true)} disabled={isUpdating}>
                        {tLinkBooked('action')}
                      </Button>
                    )}
                  </span>
                </DefRow>
              )}
              {invoice.journal_entry_id && (
                <DefRow label={t('bookkeeping_label')}>
                  <Link href={`/bookkeeping/${invoice.journal_entry_id}`} className={ROW_ACTION_CLASS}>
                    {t('view_voucher')}
                  </Link>
                </DefRow>
              )}

              {/* Related documents as rows, not cards: the credit note that
                  cancels this invoice, the invoice a credit note cancels, the
                  proforma this invoice was converted from. */}
              {creditNote && (
                <DefRow label={t('def_credit_note')}>
                  <Link href={`/invoices/${creditNote.id}`} className="hover:underline">
                    {creditNote.invoice_number ?? statusLabel('draft')}
                  </Link>
                  {creditNote.status === 'draft' && creditNote.invoice_number && (
                    <span className="text-muted-foreground">{' · '}{statusLabel('draft')}</span>
                  )}
                </DefRow>
              )}
              {!creditNote && undoneCreditNote && (
                <DefRow label={t('def_credit_note')}>
                  <Link href={`/invoices/${undoneCreditNote.id}`} className="hover:underline">
                    {undoneCreditNote.invoice_number ?? ''}
                  </Link>
                  <span className="text-muted-foreground">{' · '}{tInvoices('status_credit_undone')}</span>
                </DefRow>
              )}
              {invoice.credited_invoice_id && originalInvoice && (
                <DefRow label={t('def_credits')}>
                  <Link href={`/invoices/${originalInvoice.id}`} className="hover:underline">
                    {t('title_invoice', { number: originalInvoice.invoice_number ?? '' })}
                  </Link>
                </DefRow>
              )}
              {/* The role Fakturering reads no payments and no verifikat, so it is told no amount. */}
              {isRefunded && !isInvoicer && (
                <DefRow label={t('def_refunded')}>
                  {refundedAmount === null ? (
                    <span className="text-muted-foreground">{t('payment_status_unavailable')}</span>
                  ) : (
                    <span className="tabular-nums">
                      {formatCurrency(refundedAmount, invoice.currency)}
                      {invoice.paid_at ? ` · ${formatDate(invoice.paid_at)}` : ''}
                    </span>
                  )}
                </DefRow>
              )}
              {refundPlan?.ok && isRefunded && !isInvoicer && (
                <DefRow label={t('def_refund_owed')}>
                  {creditBookedOre === null ? (
                    <span className="text-muted-foreground">{t('payment_status_unavailable')}</span>
                  ) : (
                    <span className="tabular-nums">
                      {formatCurrency(refundLedgerAmount(refundPlan, creditBookedOre), invoice.currency)}
                    </span>
                  )}
                </DefRow>
              )}
              {convertedFromInvoice && (
                <DefRow label={t('def_converted_from')}>
                  <Link href={`/invoices/${convertedFromInvoice.id}`} className="hover:underline">
                    {t(convertedFromInvoice.document_type === 'quote' ? 'title_quote' : 'title_proforma', {
                      number: convertedFromInvoice.invoice_number ?? '',
                    })}
                  </Link>
                </DefRow>
              )}
              {isQuote && quoteProgress && quoteInvoices.length > 0 && (
                <DefRow label={t('def_invoiced')}>
                  <span className="tabular-nums">
                    {t('def_quote_invoiced_progress', {
                      invoiced: formatCurrency(quoteProgress.invoiced, invoice.currency),
                      total: formatCurrency(quoteProgress.quoteSubtotal, invoice.currency),
                    })}
                    {': '}
                    {quoteInvoices.map((row, index) => (
                      <span key={row.id}>
                        {index > 0 && ', '}
                        <Link href={`/invoices/${row.id}`} className="hover:underline">
                          {t('title_invoice', { number: row.invoice_number ?? '' })}
                        </Link>
                      </span>
                    ))}
                  </span>
                </DefRow>
              )}
              {isQuote && quoteOrder && (
                <DefRow label={t('def_sales_order')}>
                  <Link href={`/sales-orders/${quoteOrder.id}`} className="hover:underline">
                    {quoteOrder.order_number ?? t('open_sales_order')}
                  </Link>
                </DefRow>
              )}
              {invoice.sales_order_id && (
                <DefRow label={t('def_sales_order')}>
                  <Link href={`/sales-orders/${invoice.sales_order_id}`} className="hover:underline">
                    {t('open_sales_order')}
                  </Link>
                </DefRow>
              )}
            </DetailSection>
          </div>

          {/* Payment: shown for paid and partially paid alike, so a partly paid
              invoice always exposes paid / remaining and the payment events. */}
          {(invoice.status === 'paid' || invoice.status === 'partially_paid') && (
            <DetailSection
              kicker={t('payment_section')}
              aside={
                invoice.status === 'paid' && invoice.paid_at ? (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {t('paid_received_at', { date: formatDate(invoice.paid_at) })}
                  </span>
                ) : undefined
              }
            >
              {/* Left out when it was not read: the payments row below says so, or is left out too. */}
              {paidAmount != null && (
                <DefRow label={t('payment_status_paid_label')}>
                  <span className="tabular-nums">{formatCurrency(paidAmount, invoice.currency)}</span>
                </DefRow>
              )}
              <DefRow label={t('payment_status_remaining_label')}>
                <span className={cn('tabular-nums', invoice.status === 'partially_paid' && 'text-attn')}>
                  {/* Of a part-paid invoice what is left to pay, as the PDF prints it. */}
                  {formatCurrency(
                    invoice.status === 'partially_paid' && !isCreditNote
                      ? remainderToPay({ ...invoice, payment_ore: paidOre }, { ore_rounding: oreRounding })
                      : (invoice.remaining_amount ??
                          Math.max(0, invoice.total - (invoice.paid_amount ?? 0))),
                    invoice.currency,
                  )}
                </span>
              </DefRow>
              {/* The role Fakturering reads no payments: an empty answer would say there are none. */}
              {!isInvoicer && (
                <DefRow label={t('payment_status_payments_heading')} className="items-baseline">
                  {paymentGap.kind === 'settled_before_accounted' ? (
                    // Migrated in as paid: the payment is in the previous system's
                    // books, so there is nothing to register here. One dated line;
                    // "inga registrerade ännu" read as still unpaid under a paid
                    // header (#2213).
                    <span className="text-muted-foreground">
                      {!paymentGap.full
                        ? t('payment_status_partial_before_migration')
                        : paymentGap.paid_at
                          ? t('payment_status_before_migration', { date: formatDate(paymentGap.paid_at) })
                          : t('payment_status_before_migration_undated')}
                    </span>
                  ) : paymentGap.kind === 'unreadable' ? (
                    <span className="text-muted-foreground">{t('payment_status_unavailable')}</span>
                  ) : (
                    <ul className="divide-y-hairline">
                      {paymentHistory.map((p) => {
                        const voucherLabel =
                          p.voucher_series && p.voucher_number != null
                            ? formatVoucher(p)
                            : null
                        return (
                          <li key={p.id} className="flex items-center gap-4 py-1.5 first:pt-0 last:pb-0">
                            <span className="tabular-nums text-muted-foreground">{formatDate(p.payment_date)}</span>
                            {p.amount != null && (
                              <span className="tabular-nums">{formatCurrency(p.amount, p.currency)}</span>
                            )}
                            {'setoff' in p && p.setoff ? (
                              <span className="text-xs text-muted-foreground">{t('payment_status_setoff')}</span>
                            ) : null}
                            {p.journal_entry_id && voucherLabel ? (
                              <Link
                                href={`/bookkeeping/${p.journal_entry_id}`}
                                className="ml-auto text-xs text-muted-foreground hover:text-foreground hover:underline tabular-nums"
                              >
                                {t('payment_status_view_voucher', { label: voucherLabel })}
                              </Link>
                            ) : (
                              <span className="ml-auto text-xs text-muted-foreground">
                                {t('payment_status_view_voucher_unlinked')}
                              </span>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </DefRow>
              )}
              {/* Betalningsbekräftelse (#1693): a fresh BETALD render the customer
                  can be handed. It belongs to the payment, not the invoice, and
                  is a different document from the archived original. */}
              {canSendPaymentConfirmation && (
                <DefRow label={t('payment_confirmation_label')}>
                  <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <button
                      type="button"
                      onClick={downloadPaymentConfirmation}
                      disabled={isDownloadingConfirmation}
                      title={t('payment_confirmation_hint')}
                      className={cn(ROW_ACTION_CLASS, 'inline-flex items-center gap-1')}
                    >
                      {isDownloadingConfirmation && <SpinnerIcon className="h-3 w-3 animate-spin" />}
                      {t('payment_confirmation_download_short')}
                    </button>
                    {doors.sendPaymentConfirmation && (
                      <button
                        type="button"
                        onClick={() => setShowConfirmationSendDialog(true)}
                        disabled={!canWrite || !customerHasEmail || !canEmail}
                        title={
                          !canWrite
                            ? t('viewer_disabled_tooltip')
                            : !customerHasEmail
                              ? t('payment_confirmation_no_email')
                              : !canEmail
                                ? tShell('email_block_free_emails_sent')
                                : t('payment_confirmation_hint')
                        }
                        className={ROW_ACTION_CLASS}
                      >
                        {t('payment_confirmation_send_short')}
                      </button>
                    )}
                    {doors.sendPaymentConfirmation && canWrite && customerHasEmail && !canEmail && (
                      <span className="text-xs text-muted-foreground">
                        {tShell('email_block_free_emails_sent')}{' '}
                        <Link href="/settings/billing" className={ROW_ACTION_CLASS}>
                          {t('email_plan_link')}
                        </Link>
                      </span>
                    )}
                  </span>
                </DefRow>
              )}
            </DetailSection>
          )}

          <CustomerLossNote view={customerLoss.view} />

          {collectionCase && collection.data && !collectionCaseOnTop && (
            <CollectionCaseCard
              invoiceId={invoice.id}
              view={collectionCase}
              availability={collection.data.availability}
              withdrawFee={collection.data.withdrawFee}
              invoiceStatus={invoice.status}
              canWrite={canWrite}
              onChanged={collection.setCase}
              onRefresh={collection.reload}
              onOpenHandover={() => setShowCollectionDialog(true)}
            />
          )}

          {/* Only when there is something to say: reminders were sent, or the
              invoice is owed and automatic reminders actually run (product
              switch and company toggle, remindersActiveFor) or collections
              speaks for them. A card that only says "avstängda" is noise. */}
          {(reminders.length > 0 ||
            (isInvoiceOwed(invoice) &&
              (autoRemindersEnabled === true || collectionRemindersAside !== null))) && (
            <DetailSection
              kicker={t('reminders_card_title')}
              aside={
                collectionRemindersAside ? (
                  <span className="text-xs text-muted-foreground">{collectionRemindersAside}</span>
                ) : autoRemindersEnabled === false ? (
                  <span className="text-xs text-muted-foreground">{t('reminders_disabled_aside')}</span>
                ) : reminderLadder?.on ? (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {reminderLadder.follows
                      ? t('reminders_schedule_aside', {
                          day1: reminderLadder.days[0],
                          day2: reminderLadder.days[1],
                          day3: reminderLadder.days[2],
                        })
                      : tReminders('invoice_not_in_ladder')}
                  </span>
                ) : undefined
              }
            >
              {reminders.length > 0 ? (
                <ul className="divide-y-hairline text-sm">
                  {reminders.map((reminder) => (
                    <li key={reminder.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                      <span className="tabular-nums text-muted-foreground">{formatDate(reminder.sent_at)}</span>
                      <span>{reminderLevelLabel(reminder.reminder_level as 1 | 2 | 3)}</span>
                      <span className="min-w-0 truncate text-muted-foreground">{reminder.email_to}</span>
                      {/* Chips mark exceptions: an objection is the deviation;
                          "kunden markerat som betald" reads as muted text. */}
                      {reminder.response_type === 'disputed' ? (
                        <Badge variant="destructive" className="ml-auto">{t('reminder_objection')}</Badge>
                      ) : reminder.response_type === 'marked_paid' ? (
                        <span className="ml-auto text-xs text-muted-foreground">{t('reminder_marked_paid')}</span>
                      ) : null}
                      {/* The customer's own words from the answer page; data-ph-mask: user data. */}
                      {reminder.response_note && (
                        <p className="w-full whitespace-pre-line text-xs text-muted-foreground" data-ph-mask="">
                          {t('reminder_customer_note', { note: reminder.response_note })}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">{t('reminders_empty')}</p>
              )}
            </DetailSection>
          )}

          {/* The legacy empty state asserts "sent before delivery history
              existed". A failed read produces the same empty list, so that
              claim would be a guess: say what actually happened instead. */}
          {latestPeppolDelivery && (
            <DetailSection kicker={t('peppol_status_title')}>
              <DefRow label={t('peppol_status_recipient')}>
                <span className="tabular-nums">
                  {latestPeppolDelivery.recipient_scheme}:{latestPeppolDelivery.recipient_identifier}
                </span>
              </DefRow>
              <DefRow label={t('peppol_status_label')}>
                <span>{peppolStatusLabel(latestPeppolDelivery.status)}</span>
                {latestPeppolDelivery.status_detail && (
                  <span className="block text-xs text-muted-foreground">
                    {latestPeppolDelivery.status_detail}
                  </span>
                )}
              </DefRow>
              <DefRow label={t('peppol_status_updated')}>
                <span className="tabular-nums">{formatDate(latestPeppolDelivery.status_at)}</span>
              </DefRow>
            </DetailSection>
          )}

          {isRealInvoice && !isSelfBilled && deliveriesUnreadable && (
            <DetailSection kicker={t('delivery_history_title')}>
              <p className="text-sm text-muted-foreground">
                {t('delivery_history_unreadable_description')}{' '}
                <button
                  type="button"
                  onClick={() => void retryLoadDeliveries()}
                  className={cn(ROW_ACTION_CLASS, 'text-foreground')}
                >
                  {t('delivery_history_unreadable_retry')}
                </button>
              </p>
            </DetailSection>
          )}

          {isRealInvoice && !isSelfBilled && !deliveriesUnreadable && (
            <InvoiceDeliveryHistory
              deliveries={deliveries}
              pdfThroughInvoiceId={isInvoicer ? invoice.id : undefined}
              mailboxDispatches={mailboxView.dispatches}
              emptyState={deliveryHistoryEmptyState({
                status: invoice.status,
                created_at: invoice.created_at,
                isCreditNote,
              })}
            />
          )}
        </div>
      </div>

      {/* Remove/cancel confirmation. An unissued credit-note draft and an
          unnumbered invoice draft are hard deleted; other numbered drafts are
          retained as cancelled to preserve their number series. */}
      {collection.data && (
        <SendToCollectionDialog
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoice_number}
          currency={invoice.currency}
          open={showCollectionDialog}
          onOpenChange={(next) => {
            setShowCollectionDialog(next)
            if (!next) setCollectionCheckKey((k) => k + 1)
          }}
          availability={collection.data.availability}
          onDone={collection.setCase}
        />
      )}

      {/* After a send the invoice is read again: the Påminnelser card lists sent reminders. */}
      {showReminderDialog && showReminderItem && company && (
        <SendReminderDialog
          invoiceId={invoice.id}
          companyId={company.id}
          canWrite={canWrite}
          open
          onOpenChange={setShowReminderDialog}
          onSent={() => void fetchInvoice()}
        />
      )}

      {customerLoss.view && showCustomerLossItem && (
        <CustomerLossDialog
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoice_number}
          view={customerLoss.view}
          providerName={collectionWords.provider}
          today={todayIsoStockholm()}
          open={showLossDialog}
          onOpenChange={setShowLossDialog}
          onDone={() => {
            void fetchInvoice()
            void customerLoss.refresh()
          }}
        />
      )}
      {customerLoss.view?.recovery && showRecoveryItem && (
        <RecoveredLossDialog
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoice_number}
          left={customerLoss.view.recovery.left}
          closing={customerLoss.view.recovery.closing}
          today={todayIsoStockholm()}
          open={showRecoveryDialog}
          onOpenChange={setShowRecoveryDialog}
          onDone={() => {
            void fetchInvoice()
            void customerLoss.refresh()
          }}
        />
      )}

      {/* Peppol send confirmation (convention 10: confirm up front). */}
      {usageCharge && (
        <UsageLimitDialog
          kind={usageCharge.kind}
          included={usageCharge.included}
          unitPriceOre={usageCharge.unitPriceOre}
          byraName={usageCharge.byraName}
          open
          onOpenChange={(open) => {
            if (!open) setUsageCharge(null)
          }}
          // Once the charge is open, the send that was stopped goes on behind its
          // own confirmation, which shows it running. Stopped again, it sets a
          // fresh charge: the dialog has closed by then and cannot clear it.
          onContinue={() => {
            if (usageCharge.mailbox) {
              setMailboxConfirmProvider(usageCharge.mailbox)
              void sendToMailbox(usageCharge.mailbox)
            } else {
              setShowPeppolSendDialog(true)
              void sendViaPeppol()
            }
          }}
        />
      )}
      <Dialog open={showPeppolSendDialog} onOpenChange={setShowPeppolSendDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('peppol_send_confirm_title')}</DialogTitle>
            <DialogDescription>
              {t('peppol_send_confirm_description', { recipient: peppolRecipientLabel })}
            </DialogDescription>
          </DialogHeader>
          {peppolTextRowsLeftOut > 0 && (
            <AttnLine
              action={isEditableDraft && canWrite
                ? { label: t('edit_draft'), href: `/invoices/${invoice.id}/edit` }
                : undefined}
            >
              {t('peppol_send_text_rows_left_out', { count: peppolTextRowsLeftOut })}
            </AttnLine>
          )}
          {/* Bilagor ride inside the e-faktura on a draft (crm#1545). */}
          {canWrite && offersInvoiceAttachments({ channel: 'peppol', status: invoice.status, isSandbox, canEmail, invoicer: isInvoicer }) && (
            <InvoiceAttachmentsSection
              target={{ kind: 'invoice', invoiceId: invoice.id }}
              channel="peppol"
              disabled={isSendingPeppol}
              onBusyChange={setPeppolAttachmentsBusy}
            />
          )}
          <DialogFooter>
            {peppolRefusal && (
              <DialogConsequence role="alert" className="text-destructive [overflow-wrap:anywhere]">
                <span className="font-medium">{t('peppol_send_failed_title')}.</span>{' '}
                {/* A reason can name a file or quote the operator: masked, and it wraps inside a long word. */}
                <span data-ph-mask="">{peppolRefusal}</span>
              </DialogConsequence>
            )}
            <Button
              variant="ghost"
              onClick={() => setShowPeppolSendDialog(false)}
              disabled={isSendingPeppol}
            >
              {t('delete_dialog_cancel')}
            </Button>
            <Button
              onClick={() => void sendViaPeppol()}
              loading={isSendingPeppol || peppolCheck === 'checking'}
              disabled={peppolAttachmentsBusy || peppolCheck === 'checking' || peppolCheck === 'refused'}
            >
              {isSendingPeppol ? t('peppol_sending') : t('peppol_send_confirm_action')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Kivra/Billo send confirmation (convention 10: confirm up front). */}
      <Dialog
        open={mailboxConfirmProvider !== null}
        onOpenChange={(open) => {
          if (!open && !isSendingMailbox) setMailboxConfirmProvider(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('mailbox_send_confirm_title', { provider: mailboxConfirmName })}</DialogTitle>
            <DialogDescription>
              {t(
                invoice.status !== 'draft'
                  ? 'mailbox_send_confirm_issued'
                  : issuesByBooking
                    ? 'mailbox_send_confirm_draft_book'
                    : 'mailbox_send_confirm_draft',
                { provider: mailboxConfirmName },
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setMailboxConfirmProvider(null)}
              disabled={isSendingMailbox}
            >
              {t('delete_dialog_cancel')}
            </Button>
            <Button
              onClick={() => {
                if (mailboxConfirmProvider) void sendToMailbox(mailboxConfirmProvider)
              }}
              loading={isSendingMailbox}
              disabled={!canWrite}
            >
              {t('send_via_mailbox', { provider: mailboxConfirmName })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {invoice.credited_invoice_id
                ? t('remove_credit_dialog_title')
                : invoice.invoice_number
                  ? t('delete_dialog_title')
                  : t('remove_dialog_title')}
            </DialogTitle>
            <DialogDescription>
              {invoice.credited_invoice_id ? (
                t('remove_credit_dialog_desc')
              ) : invoice.invoice_number ? (
                <>
                  {t('delete_dialog_desc_with_number_1')}
                  <strong>{t('delete_dialog_status_makulerad')}</strong>
                  {t('delete_dialog_desc_with_number_2')}
                  {/* data-ph-mask: interpolates the invoice number */}
                  <span data-ph-mask="" className="mt-2 block text-muted-foreground">
                    {t('delete_dialog_number_kept', { number: invoice.invoice_number })}
                  </span>
                </>
              ) : (
                <>
                  {t('remove_dialog_desc')}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setShowDeleteDialog(false)} disabled={isDeleting}>
              {t('delete_dialog_cancel')}
            </Button>
            <Button variant="destructive" onClick={deleteInvoice} loading={isDeleting}>
              {invoice.credited_invoice_id
                ? t('remove_credit_dialog_confirm')
                : invoice.invoice_number
                  ? t('delete_dialog_confirm')
                  : t('remove_dialog_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Finalize confirmation, "Granska & skapa". Allocates the F-number and
          turns the unnumbered draft into a real, issued invoice. */}
      <Dialog open={showFinalizeDialog} onOpenChange={setShowFinalizeDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('finalize_dialog_title')}</DialogTitle>
            <DialogDescription>{t('finalize_dialog_desc')}</DialogDescription>
          </DialogHeader>
          {(seriesContinuation?.number ?? nextNumberPreview) && (
            <div className="flex items-center justify-between rounded-lg bg-secondary/40 px-4 py-3 bg-control shadow-raised">
              <span className="text-sm text-muted-foreground">{t('finalize_dialog_number_label')}</span>
              <span className="text-base font-medium tabular-nums">
                {seriesContinuation?.number ?? nextNumberPreview}
              </span>
            </div>
          )}
          {seriesContinuation && (
            <AttnLine>
              {t('finalize_series_continues', {
                highest: seriesContinuation.highest,
                number: seriesContinuation.number,
              })}
            </AttnLine>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setShowFinalizeDialog(false)} disabled={isFinalizing}>
              {t('finalize_dialog_cancel')}
            </Button>
            <Button onClick={finalizeInvoice} loading={isFinalizing}>
              {seriesContinuation
                ? t('finalize_dialog_confirm_continue', { number: seriesContinuation.number })
                : t('finalize_dialog_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* #2399: the document is not issued, so its PDF carries the UTKAST
          stamp. Say so before the file exists and offer the path to the real
          document: the same manual mark-sent (and book) as the primary
          button. "Ladda ner utkast" stays a working choice (soft guard). */}
      <Dialog
        open={draftDownloadPrompt !== null}
        onOpenChange={(open) => {
          if (!open) setDraftDownloadPrompt(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {draftDownloadPrompt === 'confirm_draft'
                ? t('draft_download_unnumbered_title')
                : t(issuesByBooking ? 'draft_download_book_title' : 'draft_download_send_title')}
            </DialogTitle>
            <DialogDescription>
              {draftDownloadPrompt === 'confirm_draft'
                ? t('draft_download_unnumbered_desc')
                : t(issuesByBooking ? 'draft_download_book_desc' : 'draft_download_send_desc')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:flex-wrap sm:gap-2 sm:space-x-0">
            <Button variant="ghost" onClick={() => setDraftDownloadPrompt(null)}>
              {tCommon('cancel')}
            </Button>
            <Button
              variant={draftDownloadPrompt === 'offer_issue' && canWrite ? 'outline' : 'default'}
              onClick={() => {
                setDraftDownloadPrompt(null)
                // Honour what was asked for: open the viewer, or save the file.
                if (pdfIntent === 'preview') previewPDF({ asDraft: true })
                else void downloadPDF({ asDraft: true })
              }}
            >
              {t(pdfIntent === 'preview' ? 'draft_download_preview_action' : 'draft_download_draft_action')}
            </Button>
            {draftDownloadPrompt === 'offer_issue' && canWrite && (
              <Button
                disabled={isUpdating}
                onClick={async () => {
                  setDraftDownloadPrompt(null)
                  if (isDeliveryNote) {
                    // Följesedel: no send dialog, the primary button is a
                    // plain status flip. Queue only once it succeeded.
                    const invoiceId = invoice.id
                    if (await updateStatus('sent')) setDownloadQueued(invoiceId)
                    return
                  }
                  setDownloadAfterSend(true)
                  openSendDialog('manual')
                }}
              >
                {t(issuesByBooking ? 'draft_download_book_action' : 'draft_download_send_action')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* The archived PDF the customer received could not be produced. Nothing
          has been downloaded at this point: a re-render is a different
          document, so the user chooses it deliberately or not at all. */}
      <Dialog
        open={pdfArchiveIssue !== null}
        onOpenChange={(open) => {
          if (!open) setPdfArchiveIssue(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('pdf_archive_issue_title')}</DialogTitle>
            <DialogDescription>
              {pdfArchiveIssue === 'document'
                ? t('pdf_archive_issue_document_desc')
                : t('pdf_archive_issue_history_desc', { appName })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setPdfArchiveIssue(null)}
              disabled={isDownloading}
            >
              {t('pdf_archive_issue_cancel')}
            </Button>
            <Button
              variant="outline"
              onClick={downloadRerenderAnyway}
              disabled={isDownloading}
            >
              {pdfIntent === 'preview'
                ? t('pdf_archive_issue_rerender_preview')
                : t('pdf_archive_issue_rerender')}
            </Button>
            <Button onClick={retryArchivedDownload} loading={isDownloading}>
              {t('pdf_archive_issue_retry')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {refundPlan?.ok && (
        <RefundCreditNoteDialog
          open={showRefundDialog}
          onOpenChange={setShowRefundDialog}
          creditNote={invoice}
          plan={refundPlan}
          onAlreadyRecorded={() => fetchInvoice()}
          onSuccess={() => {
            fetchInvoice()
            toast({
              title: t('refund_toast_title'),
              description: t('refund_toast_description', { number: invoice.invoice_number ?? '' }),
            })
          }}
        />
      )}
      <PaymentBookingDialog
        open={showPaymentDialog}
        onOpenChange={setShowPaymentDialog}
        invoice={invoice}
        paymentOre={paidOre}
        onAlreadyRecorded={() => {
          fetchInvoice()
          void collection.reloadAfterPayment()
        }}
        onSuccess={(warnings) => {
          fetchInvoice()
          // The collection case card shows the provider's amounts: read them again once the payment is reported.
          void collection.reloadAfterPayment()
          toast(outcomeToast({
            title: t('paid_toast_title'),
            description: t('paid_toast_description', { number: invoice.invoice_number ?? '' }),
          }, warnings, downloadLocale))
        }}
      />
      {invoice && (
        <SendInvoiceDialog
          open={showSendDialog}
          onOpenChange={(open) => {
            setShowSendDialog(open)
            // Cancelled: the download the user chained onto it is off too.
            if (!open) setDownloadAfterSend(false)
          }}
          invoice={invoice}
          mode={sendDialogMode}
          // An unnumbered draft is created on the same confirm, then sent;
          // a send that fails after the create leaves it numbered, and the
          // page reads it again so it shows as created.
          createsInvoice={sendCreatesInvoice}
          onInvoiceChanged={fetchInvoice}
          onSuccess={(result) => {
            if (downloadAfterSend) {
              setDownloadAfterSend(false)
              // A partial success (archive or periodisering failed) shows a
              // warning to act on; a download toast would evict it (one toast
              // at a time), so the chained download is dropped there.
              if (!result?.partial) setDownloadQueued(invoice.id)
            }
            fetchInvoice()
          }}
          // The toast's "Ladda ner PDF" queues the download rather than
          // starting it: the invoice in this closure is still the draft, and
          // the id pins it to this invoice if the user pages on meanwhile.
          manualSuccessAction={
            downloadAfterSend || invoice.is_self_billed
              ? undefined
              : { label: t('download_pdf'), onClick: () => setDownloadQueued(invoice.id) }
          }
        />
      )}

      {accrualSchedules.replanDialog}

      {/* Confirm-before-posting (convention 10): booking writes an immutable
          verifikat, so the outcome is described before the POST, not narrated
          in a toast afterwards. */}
      <ConfirmDialog
        open={showExpiredConvertDialog}
        onOpenChange={setShowExpiredConvertDialog}
        title={t('quote_expired_convert_title')}
        description={t('quote_expired_convert_description', {
          date: formatDate(invoice.valid_until ?? invoice.due_date),
        })}
        confirmLabel={t('quote_create_invoice')}
        onConfirm={async () => {
          setShowExpiredConvertDialog(false)
          await convertToInvoice()
        }}
      />

      <ConfirmDialog
        open={showExpiredOrderDialog}
        onOpenChange={setShowExpiredOrderDialog}
        title={t('quote_expired_order_title')}
        description={t('quote_expired_order_description', {
          date: formatDate(invoice.valid_until ?? invoice.due_date),
        })}
        confirmLabel={t('create_order')}
        onConfirm={async () => {
          setShowExpiredOrderDialog(false)
          await convertToOrder()
        }}
      />

      <ConfirmDialog
        open={showExpiredAcceptDialog}
        onOpenChange={setShowExpiredAcceptDialog}
        title={t('quote_expired_accept_title')}
        description={t('quote_expired_accept_description', {
          date: formatDate(invoice.valid_until ?? invoice.due_date),
        })}
        confirmLabel={t('quote_accept')}
        onConfirm={async () => {
          setShowExpiredAcceptDialog(false)
          await setQuoteDecision('accepted')
        }}
      />

      {/* crm#1202: the customer has not been sent this quote. Recording their
          yes (or building on it) is confirmed first; expiry is moot then. */}
      <ConfirmDialog
        open={unsentQuoteAction !== null}
        onOpenChange={(open) => {
          if (!open) setUnsentQuoteAction(null)
        }}
        title={t(
          unsentQuoteAction === 'invoice'
            ? 'quote_unsent_convert_title'
            : unsentQuoteAction === 'order'
              ? 'quote_unsent_order_title'
              : 'quote_unsent_accept_title',
        )}
        description={t(
          unsentQuoteAction === 'invoice'
            ? 'quote_unsent_convert_description'
            : unsentQuoteAction === 'order'
              ? 'quote_unsent_order_description'
              : 'quote_unsent_accept_description',
          { number: invoiceDisplayNumber(invoice as Invoice) },
        )}
        confirmLabel={t(
          unsentQuoteAction === 'invoice'
            ? 'quote_create_invoice'
            : unsentQuoteAction === 'order'
              ? 'create_order'
              : 'quote_accept',
        )}
        onConfirm={async () => {
          const action = unsentQuoteAction
          setUnsentQuoteAction(null)
          if (action === 'invoice') await convertToInvoice()
          else if (action === 'order') await convertToOrder()
          else if (action === 'accept') await setQuoteDecision('accepted')
        }}
      />

      <ConfirmDialog
        open={showConfirmationSendDialog}
        onOpenChange={setShowConfirmationSendDialog}
        title={t('payment_confirmation_confirm_title')}
        description={t('payment_confirmation_confirm_description', {
          number: invoiceDisplayNumber(invoice as Invoice),
          email: invoice.customer?.email ?? '',
        })}
        confirmLabel={t('payment_confirmation_confirm_action')}
        onConfirm={sendPaymentConfirmation}
      >
        {noMailNotice}
      </ConfirmDialog>

      {resendDelivery && (
        <ConfirmDialog
          open={showResendDialog}
          onOpenChange={setShowResendDialog}
          title={t('resend_confirm_title')}
          description={t('resend_confirm_description', {
            number: invoiceDisplayNumber(invoice as Invoice),
            email: invoice.customer?.email ?? '',
            date: resendDelivery.sent_at ? formatDate(resendDelivery.sent_at) : '',
          })}
          confirmLabel={t('resend_confirm_action')}
          onConfirm={() => resendInvoice()}
        >
          {noMailNotice}
        </ConfirmDialog>
      )}
      {/* Never emailed from here: the PDF is made now, so the dialog says it
          may differ from the one issued if anything changed since. */}
      {resendFresh && !resendFirst && (
        <ConfirmDialog
          open={showResendDialog}
          onOpenChange={setShowResendDialog}
          title={t('resend_fresh_confirm_title')}
          description={t('resend_fresh_confirm_description', {
            number: invoiceDisplayNumber(invoice as Invoice),
            email: invoice.customer?.email ?? '',
          })}
          confirmLabel={t('resend_fresh_confirm_action')}
          onConfirm={() => resendInvoice()}
        >
          {noMailNotice}
        </ConfirmDialog>
      )}
      {/* The customer's first email of it, so the due date is worth a look:
          the invoice may have waited since it was issued. */}
      {resendFirst && (
        <ConfirmDialog
          open={showResendDialog}
          onOpenChange={setShowResendDialog}
          title={t('resend_first_confirm_title')}
          description={t('resend_first_confirm_description', {
            number: invoiceDisplayNumber(invoice as Invoice),
            email: invoice.customer?.email ?? '',
            date: formatDate(invoice.due_date),
          })}
          confirmLabel={t('resend_fresh_action')}
          onConfirm={() => resendInvoice(true)}
        >
          {noMailNotice}
        </ConfirmDialog>
      )}

      {canCopyToCustomers && showCopyToCustomers && (
        <CopyInvoiceToCustomersDialog
          open={showCopyToCustomers}
          onOpenChange={setShowCopyToCustomers}
          invoiceId={invoice.id}
          sourceCustomerId={invoice.customer_id}
        />
      )}

      {canUncredit && (
        <UncreditInvoiceDialog
          invoice={{ id: invoice.id, invoice_number: invoice.invoice_number ?? null }}
          copyHref={newEditorHref({ copyFromId: invoice.id })}
          open={showUncreditDialog}
          onOpenChange={setShowUncreditDialog}
          onUncredited={fetchInvoice}
        />
      )}

      {isQuote && quoteProgress && (
        <QuotePartDialog
          quote={{
            id: invoice.id,
            invoice_number: invoice.invoice_number ?? null,
            subtotal: quoteProgress.quoteSubtotal,
            currency: invoice.currency,
          }}
          conversions={quoteInvoices}
          open={showQuotePartDialog}
          onOpenChange={setShowQuotePartDialog}
        />
      )}

      {showLinkBooked && (
        <LinkBookedVoucherDialog
          ledger="customer"
          invoiceId={invoice.id}
          amount={getDisplayTotal(invoice, { ore_rounding: oreRounding }).displayed}
          currency={invoice.currency}
          onOpenChange={setShowLinkBooked}
          onLinked={fetchInvoice}
        />
      )}

      <ConfirmDialog
        open={showBookConfirm}
        onOpenChange={setShowBookConfirm}
        title={t('confirm_book_title')}
        description={
          bookVoucherPreview
            ? t('confirm_book_description', {
                voucher: bookVoucherPreview,
                number: invoiceDisplayNumber(invoice as Invoice),
                amount: formatCurrency(
                  getDisplayTotal(invoice, { ore_rounding: oreRounding }).displayed,
                  invoice.currency,
                ),
              })
            : t('confirm_book_description_generic', {
                number: invoiceDisplayNumber(invoice as Invoice),
              })
        }
        confirmLabel={t('book_action')}
        onConfirm={handleBook}
      />
    </div>
  )
}
