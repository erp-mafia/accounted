'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useAccounts, useCashAccounts, useCompanySettings, useFiscalPeriods } from '@/lib/reference-data/hooks'
import { foreignPayeeChoiceForDraft } from '@/lib/invoices/editor/payment-summary'
import { invoicePayeeAccountLabel } from '@/lib/cash-accounts/invoice-payee-rules'
import { hasRequiredInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { InvoicePaymentDetailsPanel } from '@/components/invoices/InvoicePaymentDetailsPanel'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { KonteringLinesEditor } from '@/components/bookkeeping/KonteringLinesEditor'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { proposeSendLines } from '@/lib/bookkeeping/propose-send-lines'
import { fiscalYearOpenedBy } from '@/lib/bookkeeping/suggest-fiscal-period'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { fiscalYearLockedToCalendar } from '@/lib/company/entity-type'
import { creditPreviewIssueOre, fetchOreRoundingAccountOff } from '@/lib/bookkeeping/ledger-carried-sek'
import { getAmountToPay, hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { lineBalance, storedLineAmount } from '@/lib/bookkeeping/line-balance'
import { createClient } from '@/lib/supabase/client'
import { getResponseErrorMessage } from '@/lib/errors/get-error-message'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { creditBooksOriginalFirst, creditNoteNeedsJournalEntry, invoiceBookingMoment, issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { getDeductionShareBookedByPayout } from '@/lib/invoices/rot-rut-payout-recognition'
import { itemHasAccrual } from '@/lib/bookkeeping/accruals/account-suggestions'
import { explainVatTreatment, requiresSwedishVatAcknowledgement } from '@/lib/invoices/vat-rules'
import { VatTreatmentNotice } from '@/components/invoices/VatTreatmentNotice'
import { InvoicePartiesNotice } from '@/components/invoices/InvoicePartiesNotice'
import { invoicePartiesVerdict } from '@/lib/invoices/invoice-parties'
import { InvoiceAttachmentsSection } from '@/components/invoices/InvoiceAttachmentsSection'
import { EmailTextRows, type EmailTextOverride } from '@/components/invoices/editor/EmailTextRows'
import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { offersInvoiceAttachments } from '@/lib/invoices/invoice-attachment-limits'
import { ChevronDownIcon } from '@/components/icons'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'
import type { Customer, EntityType } from '@/types'
import type { InvoiceWithRelations } from '@/components/invoices/types'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { loadBasCatalog, type CatalogAccount } from '@/lib/bookkeeping/bas-catalog-client'
import { confirmFailure, createBeforeSend, numberBeforeCreate } from '@/lib/invoices/create-before-send'
import { bookingRowsMadeFrom } from '@/lib/invoices/invoice-as-read'
import { isUnconfirmedSend } from '@/lib/invoices/unconfirmed-send'
import { preIssueRefusalText, savedDraftPreIssueRefusal } from '@/lib/invoices/editor/pre-issue-refusal'
import { readNextNumberPreview, type NextNumberPreview } from '@/lib/invoices/next-number-preview'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  MAX_INVOICE_EMAIL_RECIPIENTS,
  parseInvoiceRecipientText,
  resolveInvoiceEmailRecipients,
} from '@/lib/invoices/email-recipients'

/** GET /api/invoices/[id]/preview-email: what the send mails, and what editing starts from. */
interface SavedEmailText {
  subject: string
  message: string
  editable: EmailTextOverride
}

function isSavedEmailText(value: unknown): value is SavedEmailText {
  const text = value as Partial<SavedEmailText> | null | undefined
  return (
    typeof text?.subject === 'string' &&
    typeof text.message === 'string' &&
    typeof text.editable?.subject === 'string' &&
    typeof text.editable?.body === 'string'
  )
}

interface SendInvoiceDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoice: InvoiceWithRelations
  /** 'email' sends via email, 'manual' marks as sent without email */
  mode: 'email' | 'manual'
  /** `partial`: the document is sent but a follow-up step (PDF archive,
   *  periodisering, delivery history) failed and the toast says so. */
  onSuccess: (result?: { partial: boolean }) => void
  /**
   * Follow-up offered on the manual mark-sent toast (#2399): the user who
   * marks an invoice as sent by hand usually wants the issued PDF next, to
   * mail it themselves. Omitted when the caller already downloads it.
   */
  manualSuccessAction?: { label: string; onClick: () => void }
  /**
   * An unnumbered draft of a customer invoice: the confirm creates it first
   * (lib/invoices/create-before-send.ts), then sends it, on one press. The
   * dialog says which number it gets and asks the checks the send would
   * refuse after the create (pre-issue-refusal) before anything is numbered.
   */
  createsInvoice?: boolean
  /**
   * The invoice may have changed without being sent (created but not sent, a
   * series continued, its VAT treatment by the VIES check, its exchange
   * rate): the caller reads it again.
   */
  onInvoiceChanged?: () => void | Promise<void>
}

/** Refusals of a send that leave the invoice issued: it is no longer a draft to send. */
const ISSUED_ALL_THE_SAME = new Set([
  'INVOICE_MARK_SENT_BOOKING_UNREAD',
  'INVOICE_SEND_ISSUED_NOT_DELIVERED',
  'INVOICE_SEND_UNCONFIRMED',
])

/** The footer's left when the primary cannot go or did not: what, why, and the way to fix it where there is one. */
interface FooterLine {
  title: string | null
  message: string
  fix?: { label: string; href: string } | null
}

/** Refusals the dialog's body already states with their fix (the payee panel, the parties notice). */
const REFUSALS_SHOWN_IN_BODY = new Set([
  'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
  'INVOICE_SEND_SELLER_ADDRESS_MISSING',
  'INVOICE_SEND_BUYER_ADDRESS_MISSING',
])

export default function SendInvoiceDialog({
  open,
  onOpenChange,
  invoice,
  mode,
  onSuccess,
  manualSuccessAction,
  createsInvoice = false,
  onInvoiceChanged,
}: SendInvoiceDialogProps) {
  const { toast } = useToast()
  const supabase = createClient()
  const { company, role, isSandbox } = useCompany()
  const canCustomizeRecipients = role === 'owner' || role === 'admin'
  const canEmail = useEmailSending()
  const t = useTranslations('invoice_send_dialog')
  const tCommon = useTranslations('common')
  const tVat = useTranslations('vat_treatment_notice')
  const tPay = useTranslations('invoice_editor_pay')
  // The editor's sentences for the number, the checks before a create and a
  // send that failed after it, and the invoice page's for a failed create.
  const tShell = useTranslations('invoice_editor_shell')
  const tEditor = useTranslations('invoice_editor')
  const tDetail = useTranslations('invoice_detail')
  const tForm = useTranslations('invoice_editor_form')
  const locale = useLocale() as 'sv' | 'en'
  const isCreditNote = !!invoice.credited_invoice_id
  const isCreditRepair = isCreditNote && invoice.status === 'sent'
  // crm#1202: an offert is sent as an offert. It never books, so the dialog
  // must not title it "Skicka faktura" or show a verifikat it will not post.
  const isQuote = invoice.document_type === 'quote'
  const isRealInvoice = !invoice.document_type || invoice.document_type === 'invoice'
  // The send reads a foreign draft's rate again before it books (refreshDraftRate).
  const readsRateAtIssue =
    isRealInvoice && !isCreditNote && invoice.status === 'draft' && !isKronorCurrency(invoice.currency)

  const [isSubmitting, setIsSubmitting] = useState(false)
  // A file still uploading to the invoice's attachments holds the send.
  const [attachmentsBusy, setAttachmentsBusy] = useState(false)
  // The same rule as the editor's confirm (#79).
  const showAttachments = offersInvoiceAttachments({ channel: mode, status: invoice.status, isSandbox, canEmail, invoicer: isInvoicerRole(role) })
  // Session-cached reference data (lib/reference-data), seeded by the
  // dashboard layout: settings, the period containing the invoice date and
  // the chart are known on the first paint, so opening the dialog costs no
  // reference requests. Only the credit-note original lookup and the BAS
  // catalogue (module-cached) are still loaded in init().
  const {
    settings: companySettings,
    isLoading: settingsLoading,
    error: settingsError,
    refetch: refetchCompanySettings,
  } = useCompanySettings()
  // A draft with nothing to pay to in its currency: the send guard refuses
  // it (INVOICE_SEND_PAYMENT_ACCOUNT_MISSING, same rule), so the dialog
  // shows the payment-details panel in its body instead of a refusal in the
  // footer. An administrator fixes it there (the bank connection's IBAN in
  // one click, or the fields); a member is asked to get them added, or on a
  // foreign-currency draft to pick an account in the editor.
  const isCompanyAdmin = role === 'owner' || role === 'admin'
  const payeeGap =
    invoice.status === 'draft' && !!companySettings && !hasRequiredInvoicePaymentAccount(companySettings, invoice)
  // The server refused a press for want of a payee the cached settings did
  // not show missing: the panel opens with its fields, and a save retries.
  const [payeeRefused, setPayeeRefused] = useState(false)
  const [retryAfterPayee, setRetryAfterPayee] = useState(false)
  const { cashAccounts, isLoading: cashAccountsLoading } = useCashAccounts()
  const foreignPayee = useMemo(
    () =>
      foreignPayeeChoiceForDraft({
        settings: companySettings,
        invoice,
        accounts: cashAccountsLoading ? null : cashAccounts,
        canEditCompany: isCompanyAdmin,
        label: invoicePayeeAccountLabel,
      }),
    [companySettings, invoice, cashAccounts, cashAccountsLoading, isCompanyAdmin],
  )
  const {
    periods: fiscalPeriods,
    isLoading: periodsLoading,
    error: periodsError,
    refresh: refreshPeriods,
  } = useFiscalPeriods()
  const { accounts } = useAccounts()
  // /api/settings used to fall back to the company row's entity type when
  // company_settings.entity_type is null; the cached row does not, so the
  // fallback is explicit here (same rule as deriveSupplierInvoiceDefaults).
  const entityType: EntityType =
    (companySettings?.entity_type as EntityType | null | undefined) ??
    company?.entity_type ??
    'enskild_firma'
  const periodName = useMemo(
    () =>
      fiscalPeriods.find(
        (p) => p.period_start <= invoice.invoice_date && invoice.invoice_date <= p.period_end,
      )?.name ?? '',
    [fiscalPeriods, invoice.invoice_date],
  )
  const deferBooking = !!companySettings?.defer_invoice_booking
  const [isInitialized, setIsInitialized] = useState(false)
  // The dialog could not load what it needs: said in the dialog with
  // "Försök igen" (Stil v3, never a toast that closes it); the attempt
  // counter re-runs the load.
  const [initError, setInitError] = useState<string | null>(null)
  const [initAttempt, setInitAttempt] = useState(0)
  // A refused send says so in the footer, where the action is.
  const [submitError, setSubmitError] = useState<string | null>(null)
  // createsInvoice: the number the invoice gets (null while it is read), the
  // number this confirm gave it, and whether the failure above was the create.
  const [numbering, setNumbering] = useState<NextNumberPreview | null>(null)
  const [createdNumber, setCreatedNumber] = useState<string | null>(null)
  const [createFailed, setCreateFailed] = useState(false)
  const [issuedAnyway, setIssuedAnyway] = useState(false)
  // The mail provider gave no clear answer: the customer may have it already.
  const [sendUnclear, setSendUnclear] = useState(false)
  // Changed while it was being issued: what is shown and edited here is for
  // the invoice as it was, so the next confirm is made in a new dialog.
  const [changedSince, setChangedSince] = useState(false)
  // One confirm at a time: a second press while one runs does nothing.
  const confirmingRef = useRef(false)
  // The proposed rows read as a table; "Ändra konteringen" turns them into
  // the editor. Extra copies sit behind "Fler alternativ".
  const [editingLines, setEditingLines] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [shouldBookOnIssue, setShouldBookOnIssue] = useState(true)
  // A kontantmetod ROT/RUT original whose Skatteverket share is not booked
  // yet: its credit reverses the customer's share alone.
  const [deductionBookedSek, setDeductionBookedSek] = useState<number | null>(null)
  // A kreditfaktura that takes all of its original mirrors the öresavrundning
  // booked for it (creditNoteIssueOre), as createCreditNoteJournalEntry books it.
  const [creditIssueOre, setCreditIssueOre] = useState(0)
  // 3740 switched off in the kontoplan: the issue books the exact total
  // (oreRoundingAccountOff), so the preview shows no rounding row.
  const [oreAccountOff, setOreAccountOff] = useState(false)
  const [catalog, setCatalog] = useState<CatalogAccount[]>([])
  const [editLines, setEditLines] = useState<FormLine[]>([])
  const [hasEdited, setHasEdited] = useState(false)
  // What the grid was seeded from. The page can read the invoice again under
  // an open dialog, and edited rows stay as they are: the server books them
  // only on the invoice they were made from.
  const editLinesMadeFrom = useRef('')
  const [fixedCc, setFixedCc] = useState<string[]>([])
  const [fixedBcc, setFixedBcc] = useState<string[]>([])
  const [additionalCcText, setAdditionalCcText] = useState('')
  const [additionalBccText, setAdditionalBccText] = useState('')
  // The email's subject and message, as on the editor's Mejl tab: read from
  // the saved document (null while loading), editable for this send only.
  const [emailText, setEmailText] = useState<SavedEmailText | null>(null)
  const [emailTextFailed, setEmailTextFailed] = useState(false)
  const [emailOverride, setEmailOverride] = useState<EmailTextOverride | null>(null)
  const accountNameByNumber = useMemo(() => {
    const names = new Map(catalog.map((account) => [account.account_number, account.account_name]))
    for (const account of accounts) names.set(account.account_number, account.account_name)
    return names
  }, [accounts, catalog])

  // The accrual book-at-issue path (both email send and manual mark-sent)
  // lets the user adjust the proposed lines before booking (same editor as
  // PaymentBookingDialog). Credit notes keep the read-only preview, as do
  // invoices with periodiserade rows: the server generator defers those to
  // 29xx and creates dissolution schedules, which user-edited lines bypass.
  // SEK only: the generated path stamps FX metadata (currency, exchange rate)
  // on the receivable line, which custom lines cannot carry.
  const hasAccrualItems = (invoice.items ?? []).some((item) => itemHasAccrual(item))
  const editable =
    !isCreditNote && shouldBookOnIssue && !hasAccrualItems && invoice.currency === 'SEK'

  // Why the VAT treatment is what it is (#2749, #2558), off the stored lines.
  // Sending Swedish VAT to an EU customer whose reverse charge is blocked
  // needs an explicit tick; a Swedish rate to a validated EU or non-EU
  // business is only warned about. A one-click VIES check inside the dialog
  // validates the customer server-side; the local copy mirrors it so the
  // sentence flips to "the lines still carry Swedish VAT" with the edit
  // link, and the page reads the invoice again: the check can move the
  // draft's VAT treatment, and the rows follow it. Credit notes
  // mirror their original and are left alone; a non-momsregistrerad seller
  // charges nothing and has nothing to explain; and an invoice made under a
  // VAT registration in another country carries no Swedish VAT to explain.
  const [validatedCustomer, setValidatedCustomer] = useState<Customer | null>(null)
  // Null when the customer was deleted (crm#263): nothing to explain then.
  const vatCustomer = validatedCustomer ?? invoice.customer
  const invoiceLineVatRates = useMemo(
    () =>
      (invoice.items ?? [])
        .filter((item) => item.line_type !== 'text')
        .map((item) => item.vat_rate ?? 0),
    [invoice.items],
  )
  const vatWarnings = useMemo(
    () =>
      isCreditNote || companySettings?.vat_registered === false || invoice.vat_registration_id || !vatCustomer
        ? []
        : explainVatTreatment(vatCustomer, invoiceLineVatRates),
    [isCreditNote, companySettings?.vat_registered, invoice.vat_registration_id, vatCustomer, invoiceLineVatRates],
  )
  const needsSwedishVatAcknowledgement = requiresSwedishVatAcknowledgement(vatWarnings, invoiceLineVatRates)
  const [swedishVatAcknowledged, setSwedishVatAcknowledged] = useState(false)
  // The seller's and the buyer's name and address (crm#2080): the answer the
  // send's issuable gives, so a refusal is said before the click and a
  // förenklad faktura without one goes out with a note.
  const partiesVerdict =
    invoice.status === 'draft' && companySettings
      ? invoicePartiesVerdict(invoice, invoice.customer, companySettings)
      : 'ok'
  const partiesRefused = partiesVerdict === 'seller_missing' || partiesVerdict === 'buyer_missing'
  // The confirm still creates: an unnumbered draft this dialog has not numbered yet.
  const createsOnConfirm = createsInvoice && !createdNumber
  // What the send would refuse after the create had numbered the invoice,
  // asked first in the editor's order (pre-issue-refusal): the invoice date
  // where the send books on it, settings that did not load, and the issue
  // step's own answer for this draft (issuable).
  const createRefusal =
    createsOnConfirm && isInitialized
      ? savedDraftPreIssueRefusal({ invoice, settings: companySettings, periods: fiscalPeriods })
      : null

  useEffect(() => {
    if (!open) {
      setIsInitialized(false)
      setInitError(null)
      setSubmitError(null)
      setEditingLines(false)
      setMoreOpen(false)
      setAdditionalCcText('')
      setAdditionalBccText('')
      setSwedishVatAcknowledged(false)
      setValidatedCustomer(null)
      setPayeeRefused(false)
      setRetryAfterPayee(false)
      setNumbering(null)
      setCreatedNumber(null)
      setCreateFailed(false)
      setIssuedAnyway(false)
      setSendUnclear(false)
      setChangedSince(false)
      return
    }

    // Reference data still loading (no seed, first mount of the session):
    // the effect re-runs once it lands.
    if (settingsLoading || periodsLoading) return

    let cancelled = false
    setInitError(null)

    async function init() {
      try {
        if (!company?.id) throw new Error(t('no_active_company'))
        if (settingsError) throw new Error(t('company_settings_failed'))
        if (periodsError) throw new Error(t('fiscal_period_failed'))

        // Read here first, so the kronor below are the ones that book. With no
        // answer they are at the stored rate, as on the page.
        if (readsRateAtIssue) {
          const rate = await fetch(`/api/invoices/${invoice.id}/refresh-exchange-rate?draft=true`, {
            method: 'POST',
            signal: AbortSignal.timeout(5000),
          })
            .then(async (response) => (response.ok ? ((await response.json()).data.exchange_rate as number) : null))
            .catch(() => null) // The send reads it again itself.
          if (cancelled) return
          if (rate !== invoice.exchange_rate) await onInvoiceChanged?.()
        }

        const originalResult = invoice.credited_invoice_id
          ? await supabase
              .from('invoices')
              .select('id, invoice_number, status, journal_entry_id, paid_at, paid_amount, total, currency, deduction_total, ore_rounding, is_self_billed')
              .eq('id', invoice.credited_invoice_id)
              .eq('company_id', company.id)
              .maybeSingle()
          : { data: null, error: null }

        if (originalResult.error) throw new Error(t('original_invoice_failed'))

        if (cancelled) return

        const method = (companySettings?.accounting_method || 'accrual') as 'accrual' | 'cash'
        // #967: deferred companies mark-sent WITHOUT booking; ekonomi books
        // later via a separate step, so neither preview nor editor applies.
        // Only a faktura books at issue (the issue step's own predicate): a
        // proforma or an offert gets no verifikat preview (crm#1202).
        const bookOnIssue = invoice.credited_invoice_id && originalResult.data
          ? creditNoteNeedsJournalEntry(method, originalResult.data)
          : issueBooksDocument(invoice, companySettings)
        let bookedShare: number | null = null
        if (
          bookOnIssue && method === 'cash' && originalResult.data &&
          (invoice.items ?? []).some((item) => !!item.deduction_type)
        ) {
          const state = await getDeductionShareBookedByPayout(
            supabase, company.id, originalResult.data, invoice.invoice_date,
          )
          // Preview only: issueCreditNote decides again when it books.
          bookedShare = state.ok ? state.bookedSek : null
        }
        // Preview only, as the share above: the credit decides again when it
        // books. Never on the two steps (no issue rounding to mirror).
        const issueOre =
          bookOnIssue && originalResult.data && bookedShare === null
            ? await creditPreviewIssueOre(
                supabase,
                company.id,
                originalResult.data,
                invoice,
                creditBooksOriginalFirst(companySettings, originalResult.data),
                companySettings ?? null,
              )
            : 0
        // 3740 switched off: the issue books the exact total.
        const accountOff =
          !invoice.credited_invoice_id && bookOnIssue && hasOreToRound(invoice)
            ? await fetchOreRoundingAccountOff(supabase, company.id).catch(() => false) // Preview only: the issue reads it again when it books and refuses on a failed read.
            : false
        if (cancelled) return
        setDeductionBookedSek(bookedShare)
        setCreditIssueOre(issueOre)
        setOreAccountOff(accountOff)

        // Line editing needs the BAS catalogue; only the accrual
        // book-at-issue path renders the editor, so skip the load elsewhere.
        let fetchedCatalog: CatalogAccount[] = []
        if (!invoice.credited_invoice_id && bookOnIssue && !hasAccrualItems) {
          fetchedCatalog = await loadBasCatalog()
        }

        if (cancelled) return

        setCatalog(fetchedCatalog)
        // The stored lists as is: the send route resolves the same lists,
        // and NULL means no fixed copies (migration 20260914110000).
        setFixedCc(companySettings?.invoice_email_cc_addresses ?? [])
        setFixedBcc(companySettings?.invoice_email_bcc_addresses ?? [])
        setShouldBookOnIssue(bookOnIssue)
        setIsInitialized(true)
      } catch (err) {
        if (cancelled) return
        setInitError(err instanceof Error ? getUserErrorMessage(err) : t('try_again'))
      }
    }

    init()
    return () => { cancelled = true }
  // companySettings is read at init time on purpose: a background
  // revalidation of the settings row must not re-run init() mid-dialog.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, invoice.id, invoice.invoice_date, company?.id, canCustomizeRecipients, settingsLoading, periodsLoading, settingsError, periodsError, initAttempt])

  // What the email says, from the rows the send reads. A failed read leaves
  // the send as it is: it goes with the document's usual texts.
  useEffect(() => {
    if (!open || mode !== 'email') {
      setEmailText(null)
      setEmailTextFailed(false)
      setEmailOverride(null)
      return
    }
    let cancelled = false
    fetch(`/api/invoices/${invoice.id}/preview-email`)
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as { data?: unknown } | null
        if (cancelled) return
        if (response.ok && isSavedEmailText(body?.data)) setEmailText(body.data)
        else setEmailTextFailed(true)
      })
      .catch(() => {
        if (!cancelled) setEmailTextFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [open, mode, invoice.id])

  // The number an unnumbered draft gets on this confirm, or where the series
  // continues, read as the finalize dialog and the editor read it. Bounded:
  // the confirm waits for the read, and one that fails leaves "Nästa lediga
  // nummer" with the create itself as the source of truth.
  useEffect(() => {
    if (!open || !createsInvoice) return
    let cancelled = false
    fetch('/api/invoices/next-number?document_type=invoice', { signal: AbortSignal.timeout(5000) })
      .then(async (response) => (response.ok ? readNextNumberPreview(await response.json()) : null))
      .catch(() => null) // A preview only: the row says "Nästa lediga nummer" and the create gives the number.
      .then((read) => {
        if (!cancelled) setNumbering(read ?? { preview: null, continuation: null })
      })
    return () => {
      cancelled = true
    }
  }, [open, createsInvoice])

  const proposedLines = useMemo(() => {
    if (!isInitialized || !shouldBookOnIssue) return []

    // The whole row: the server books from all of it (item accounts and
    // dimensions, delivery_country), so the preview must read the same. The
    // öresavrundning as the issue books it: an invoice by its own choice,
    // else the company setting, and none when 3740 is switched off; a
    // kreditfaktura only when its original's issue booked it.
    const oreRounding = isCreditNote
      ? creditIssueOre !== 0 ? { mirror: creditIssueOre } : undefined
      : oreAccountOff ? undefined : { company: companySettings ?? null }
    return proposeSendLines({ invoice, entityType, deductionBookedSek, oreRounding })
  }, [isInitialized, shouldBookOnIssue, entityType, invoice, deductionBookedSek, isCreditNote, creditIssueOre, oreAccountOff, companySettings])

  const additionalCc = useMemo(
    () => parseInvoiceRecipientText(additionalCcText),
    [additionalCcText],
  )
  const additionalBcc = useMemo(
    () => parseInvoiceRecipientText(additionalBccText),
    [additionalBccText],
  )
  const invalidAdditionalRecipient = [...additionalCc, ...additionalBcc]
    .find((address) => !EMAIL_PATTERN.test(address))
  const fixedRecipients = resolveInvoiceEmailRecipients({
    to: invoice.customer?.email ?? '',
    configuredCc: fixedCc,
    configuredBcc: fixedBcc,
    customerCc: invoice.customer?.invoice_email_cc_addresses,
    customerBcc: invoice.customer?.invoice_email_bcc_addresses,
  })
  const resolvedRecipients = resolveInvoiceEmailRecipients({
    to: invoice.customer?.email ?? '',
    configuredCc: fixedCc,
    configuredBcc: fixedBcc,
    customerCc: invoice.customer?.invoice_email_cc_addresses,
    customerBcc: invoice.customer?.invoice_email_bcc_addresses,
    additionalCc,
    additionalBcc,
  })
  const recipientError = invalidAdditionalRecipient
    ? t('recipient_invalid', { address: invalidAdditionalRecipient })
    : exceedsInvoiceEmailRecipientLimit(resolvedRecipients)
      ? t('recipient_too_many', { count: MAX_INVOICE_EMAIL_RECIPIENTS })
      : null

  // Seed the editable grid from the proposal, and follow the proposal while
  // the user has not edited it (a refreshed company setting can change the
  // öresavrundning rows): with no edits the send books the proposal, so the
  // grid must show it. Edits are never clobbered.
  useEffect(() => {
    if (!open) {
      setEditLines([])
      setHasEdited(false)
      return
    }
    if (isInitialized && editable && !hasEdited) {
      setEditLines(proposedLines.map((line) => ({ ...line })))
      editLinesMadeFrom.current = bookingRowsMadeFrom(invoice)
    }
  }, [open, isInitialized, editable, hasEdited, proposedLines, invoice])

  const activeLines = editable ? editLines : proposedLines

  const { totalDebit, totalCredit, balanced: isBalanced } = useMemo(() => lineBalance(activeLines), [activeLines])
  // A row carrying an amount but no account would be silently dropped from
  // the POST while staying visible in the grid; block submit instead.
  const hasOrphanAmounts = activeLines.some(
    (line) => !line.account_number && (storedLineAmount(line.debit_amount) || storedLineAmount(line.credit_amount)),
  )

  const updateLine = (index: number, field: keyof FormLine, value: string) => {
    setHasEdited(true)
    setEditLines((prev) => {
      const next = [...prev]
      const updated = { ...next[index], [field]: value }

      // Debit/credit exclusion: clear the other when one is entered
      if (field === 'debit_amount' && value) {
        updated.credit_amount = ''
      } else if (field === 'credit_amount' && value) {
        updated.debit_amount = ''
      }

      next[index] = updated
      return next
    })
  }

  const addLine = () => {
    setHasEdited(true)
    setEditLines((prev) => [
      ...prev,
      { account_number: '', debit_amount: '', credit_amount: '', line_description: '' },
    ])
  }

  const removeLine = (index: number) => {
    if (editLines.length <= 2) return
    setHasEdited(true)
    setEditLines((prev) => prev.filter((_, i) => i !== index))
  }

  const handleConfirm = async () => {
    if (editable && (!isBalanced || hasOrphanAmounts)) return
    if (mode === 'email' && recipientError) return
    if (mode === 'email' && attachmentsBusy) return
    if (payeeGap) return
    if (needsSwedishVatAcknowledgement && !swedishVatAcknowledged) return
    if (createsOnConfirm && (numbering === null || createRefusal !== null)) return
    if (confirmingRef.current) return
    confirmingRef.current = true
    setIsSubmitting(true)
    setSubmitError(null)
    setCreateFailed(false)
    setIssuedAnyway(false)
    setSendUnclear(false)

    // createsInvoice: the create first, then the send below on the number it
    // got. A press after a create whose send failed goes straight to the
    // send (the number is known), so nothing is numbered twice.
    let numbered: string | null = null
    if (createsInvoice) {
      const created = await createBeforeSend({
        invoiceId: invoice.id,
        invoiceNumber: numberBeforeCreate(createdNumber, invoice.invoice_number),
        continuation: numbering?.continuation ?? null,
        reread: readInvoiceNumber,
      })
      if (!created.ok) {
        setCreateFailed(true)
        setSubmitError(
          getUserErrorMessage(created.error ?? new Error(`HTTP ${created.status}`), {
            locale,
            context: 'invoice',
            statusCode: created.status || undefined,
          }),
        )
        setIsSubmitting(false)
        confirmingRef.current = false
        // The series may have been saved, or another tab created it: the
        // page shows the invoice as it stands.
        onInvoiceChanged?.()
        return
      }
      numbered = created.invoiceNumber
      setCreatedNumber(created.invoiceNumber)
    }

    try {
      const url = mode === 'email'
        ? `/api/invoices/${invoice.id}/send`
        : `/api/invoices/${invoice.id}/mark-sent`

      // Untouched proposal: send no body so the server generates the entry
      // itself (per-item revenue accounts, dimensions, FX metadata). Only
      // actual edits override the generator.
      const apiLines = editable && hasEdited
        ? editLines
            .filter((l) => l.account_number && (parseFloat(l.debit_amount) || parseFloat(l.credit_amount)))
            .map((l) => ({
              account_number: l.account_number,
              debit_amount: parseFloat(l.debit_amount) || 0,
              credit_amount: parseFloat(l.credit_amount) || 0,
              line_description: l.line_description || undefined,
              dimensions:
                l.dimensions && Object.keys(l.dimensions).length > 0
                  ? l.dimensions
                  : undefined,
            }))
        : undefined

      const payload = {
        ...(apiLines ? { lines: apiLines, made_from: editLinesMadeFrom.current } : {}),
        ...(mode === 'email' && canCustomizeRecipients && additionalCc.length > 0
          ? { additional_cc: additionalCc }
          : {}),
        ...(mode === 'email' && canCustomizeRecipients && additionalBcc.length > 0
          ? { additional_bcc: additionalBcc }
          : {}),
        // This send's own subject and message; not stored on the invoice.
        ...(mode === 'email' && emailOverride
          ? { email_subject: emailOverride.subject, email_body: emailOverride.body }
          : {}),
      }
      const hasPayload = Object.keys(payload).length > 0

      const response = await fetch(url, {
        method: 'POST',
        ...(hasPayload
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }
          : {}),
      })

      if (!response.ok) {
        // Nothing to pay to: the panel in the body says so and fixes it, so
        // the footer stays free of the long refusal.
        const refusal = (await response.clone().json().catch(() => null)) as { error?: { code?: string } } | null
        if (refusal?.error?.code === 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING') {
          setPayeeRefused(true)
          setIsSubmitting(false)
          confirmingRef.current = false
          if (numbered) onInvoiceChanged?.()
          return
        }
        // Issued all the same: read again, and never called sendable from here.
        if (ISSUED_ALL_THE_SAME.has(refusal?.error?.code ?? '')) {
          setIssuedAnyway(true)
          setSendUnclear(isUnconfirmedSend(refusal))
          if (!numbered) onInvoiceChanged?.()
        }
        if (refusal?.error?.code === 'INVOICE_CHANGED_DURING_ISSUE') {
          setChangedSince(true)
          if (!numbered) onInvoiceChanged?.()
        }
        // In the reader's language already: thrown, it would be mapped once
        // more below, where an English sentence becomes the generic one.
        setSubmitError(await getResponseErrorMessage(response, 'invoice', locale))
        setIsSubmitting(false)
        confirmingRef.current = false
        if (numbered) onInvoiceChanged?.()
        return
      }
      const data = await response.json()

      onSuccess({ partial: !!data.partial })

      if (mode === 'email') {
        onOpenChange(false)
        const successMessage = data.message || t(isQuote ? 'send_quote_success_default' : 'send_success_default', {
          email: invoice.customer?.email ?? '',
        })
        toast({
          title: t(
            shouldBookOnIssue && !data.partial
              ? isCreditNote
                ? 'credit_send_book_success_title'
                : 'send_book_success_title'
              : isCreditNote
                ? 'credit_send_success_title'
                : isQuote
                  ? 'send_quote_success_title'
                  : 'send_success_title',
          ),
          description: data.partial
            ? t('partial_success', { message: successMessage })
            : isCreditNote
              ? t('credit_send_success', { email: invoice.customer?.email ?? '' })
              : successMessage,
        })
      } else {
        // For manual send, just close: no email to confirm
        onOpenChange(false)
        toast({
          title: t(
            isCreditRepair
              ? 'credit_repair_success_title'
              : shouldBookOnIssue && !data.partial
                ? isCreditNote
                  ? 'credit_mark_book_success_title'
                  : 'mark_book_success_title'
              : isCreditNote
                ? 'credit_mark_success_title'
                : isQuote
                  ? 'mark_quote_success_title'
                  : 'mark_success_title',
          ),
          description: data.partial
            ? t('mark_partial_success')
            : isCreditNote
              ? shouldBookOnIssue
                ? t('credit_mark_success_voucher_created')
                : t('credit_mark_success_no_voucher')
              : shouldBookOnIssue
                ? t('mark_success_voucher_created')
                : undefined,
          // A partial success asks the user to check the bookkeeping first;
          // the PDF offer would pull attention away from that.
          ...(manualSuccessAction && !data.partial
            ? {
                action: (
                  <ToastAction
                    altText={manualSuccessAction.label}
                    onClick={manualSuccessAction.onClick}
                  >
                    {manualSuccessAction.label}
                  </ToastAction>
                ),
              }
            : {}),
        })
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? getUserErrorMessage(error, { locale }) : t('try_again'))
      // Created but not sent: the invoice holds its number and the page shows it so.
      if (numbered) onInvoiceChanged?.()
    }

    setIsSubmitting(false)
    confirmingRef.current = false
  }

  // The invoice as it stands, for a create refused because it already holds
  // a number (another tab, a double press): RLS and the company scope it.
  const readInvoiceNumber = async () => {
    if (!company?.id) return null
    const { data } = await supabase
      .from('invoices')
      .select('status, invoice_number')
      .eq('id', invoice.id)
      .eq('company_id', company.id)
      .maybeSingle()
    return (data as { status: string; invoice_number: string | null } | null) ?? null
  }

  // The panel saved the payment details (the settings cache is refetched):
  // the send stays blocked until the settings show them. A press the server
  // refused is retried, since the person already confirmed it.
  const handlePayeeSaved = async () => {
    await refetchCompanySettings()
    if (payeeRefused) {
      setPayeeRefused(false)
      setRetryAfterPayee(true)
    }
  }
  useEffect(() => {
    if (!retryAfterPayee || payeeGap || isSubmitting) return
    setRetryAfterPayee(false)
    void handleConfirm()
  // handleConfirm is this render's: it reads the refetched settings.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryAfterPayee, payeeGap, isSubmitting])

  const handleClose = () => {
    onOpenChange(false)
  }

  const retryInit = () => {
    if (settingsError) void refetchCompanySettings()
    if (periodsError) void refreshPeriods()
    setInitAttempt((n) => n + 1)
  }

  const showJournalPreview = shouldBookOnIssue && proposedLines.length > 0
  const customerEmail = invoice.customer?.email ?? ''
  const voucherDescription = t(isCreditNote ? 'credit_voucher_description' : 'voucher_description', {
    numberSpace: invoice.invoice_number ? ` ${invoice.invoice_number}` : '',
    customerSuffix: invoice.customer?.name ? `, ${invoice.customer.name}` : '',
  })
  // Rows that carry an amount: a blank row added in the editor is not
  // something that books (an amount without an account stays visible).
  const shownLines = activeLines.filter(
    (line) => (parseFloat(line.debit_amount) || 0) !== 0 || (parseFloat(line.credit_amount) || 0) !== 0,
  )
  // The invoice of a year not recorded yet opens it when it books, for every
  // role that issues invoices (fiscalYearOpenedBy, next-fiscal-year.ts).
  const opensYear = periodName
    ? null
    : fiscalYearOpenedBy(invoice.invoice_date, fiscalPeriods, todayIsoStockholm(), fiscalYearLockedToCalendar(entityType))
  const journalLabel = periodName || opensYear
    ? t('journal_label_dated', { date: formatDate(invoice.invoice_date) })
    : t('journal_label')
  // Why nothing books now (an offert, kontantmetoden, a deferred booking):
  // where the document goes is the footer's job.
  const explainText = isQuote
    ? mode === 'email'
      ? t('explain_quote_email', { email: customerEmail })
      : t('explain_quote_manual')
    : !shouldBookOnIssue && isRealInvoice
      ? t(isCreditNote ? 'explain_credit_cash' : deferBooking ? 'explain_deferred' : 'explain_cash')
      : null
  // Why a kontantmetod company's invoice books now: an EU sale is booked at
  // issue (customerInvoiceBookingMoment), so the preview needs a word.
  const booksBeforePayment =
    !isCreditNote &&
    invoiceBookingMoment(companySettings) === 'payment' &&
    issueBooksDocument(invoice, companySettings)

  // createsInvoice: why the confirm cannot create, in the editor's
  // sentences. The payee panel and the parties notice in the body already
  // say theirs, with the fix.
  const createRefusalLine =
    !createRefusal || (createRefusal.kind === 'refused' && REFUSALS_SHOWN_IN_BODY.has(createRefusal.code))
      ? null
      : preIssueRefusalText(
          createRefusal,
          {
            shell: (key) => tShell(key),
            editor: (key) => tEditor(key),
            code: (code) => getUserErrorMessage({ error: { code } }, { locale, context: 'invoice' }),
          },
          { withFix: true },
        )
  // The way forward beside it, as the editor's status line offers it: the
  // date is changed in the invoice's editor, the VAT number under Moms och
  // skatt by an owner or administrator (anyone else is asked to get it added).
  const createRefusalFix =
    createRefusalLine?.fix === 'date'
      ? { label: tShell('status_date_fix'), href: `/invoices/${invoice.id}/edit` }
      : createRefusalLine?.fix === 'seller_vat' && isCompanyAdmin
        ? { label: tShell('status_seller_vat_add'), href: '/settings/tax' }
        : null
  const createRefusalFooter = createRefusalLine
    ? {
        title: createRefusalLine.title,
        message:
          createRefusalLine.fix === 'seller_vat' && !isCompanyAdmin
            ? `${createRefusalLine.message} ${tShell('status_seller_vat_ask_admin')}`
            : createRefusalLine.message,
        fix: createRefusalFix,
      }
    : null

  // The footer's left (Stil v3): what the primary does, or why it failed. A
  // send that failed after this confirm created the invoice says so in the
  // editor's words: it is saved with its number and can be sent from here
  // (not once it was issued all the same, or changed meanwhile).
  const failure = submitError
    ? confirmFailure(createFailed ? 'create' : 'send', issuedAnyway || changedSince ? null : createdNumber)
    : null
  const footerError: FooterLine | null = submitError
    ? failure === 'create_failed'
      ? { title: tDetail('finalize_failed_title'), message: submitError }
      : failure === 'saved_not_sent'
        ? { title: tShell('toast_saved_not_sent_title'), message: tShell('toast_saved_not_sent', { error: submitError }) }
        : sendUnclear
          ? { title: t('send_unclear_title'), message: submitError }
          : { title: t(isCreditNote ? 'credit_send_failed_title' : isQuote ? 'send_quote_failed_title' : 'send_failed_title'), message: submitError }
    : mode === 'email' && recipientError
      ? { title: null, message: recipientError }
      : createRefusalFooter
  const sendConsequence = !isInitialized
    ? null
    : mode === 'email'
      ? customerEmail
        ? t(shouldBookOnIssue ? 'consequence_email_book' : 'consequence_email', { email: customerEmail })
        : null
      : t(shouldBookOnIssue ? 'consequence_manual_book' : 'consequence_manual')
  // createsInvoice: the number it gets, as the Nummer row states it.
  const createNumber = numbering?.continuation?.number ?? numbering?.preview ?? null
  // Convention 10, the whole outcome up front: created with its number, then
  // where it goes, then what books. Where nothing books at the send, the
  // editor's sentence for kontantmetoden or a deferred booking.
  // A payee, an address or the tick on Swedish VAT is missing: the body says
  // which, and the footer does not promise a send that cannot go yet.
  const waitsForDetails =
    payeeGap || payeeRefused || partiesRefused || (needsSwedishVatAcknowledgement && !swedishVatAcknowledged)
  const consequence =
    sendConsequence && createsOnConfirm
      ? [
          createNumber ? t('consequence_create', { number: createNumber }) : t('consequence_create_next'),
          sendConsequence,
          ...(shouldBookOnIssue
            ? []
            : [tShell(companySettings?.accounting_method === 'cash' ? 'confirm_voucher_cash' : 'confirm_voucher_deferred')]),
        ].join(' ')
      : sendConsequence

  const labelClass = 'text-[12px] font-medium leading-4 text-muted-foreground'
  const recipientRowClass = 'grid min-h-9 grid-cols-[7rem_minmax(0,1fr)_auto] items-center gap-x-4 border-b-hairline py-1.5'
  const emailTextRowClass = 'grid min-h-9 grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-x-4 border-b-hairline py-2'
  // The Nummer row of a confirm that creates: the number, or where the series
  // continues, as the editor's confirm and the finalize dialog state it.
  const numberRow = createsOnConfirm ? (
    <div className={recipientRowClass}>
      <dt className="text-muted-foreground">{tShell('confirm_row_number')}</dt>
      <dd className="col-span-2 min-w-0 tabular-nums">
        {numbering?.continuation
          ? tShell('confirm_number_continues', {
              number: numbering.continuation.number,
              highest: numbering.continuation.highest,
            })
          : numbering?.preview
            ? tShell('confirm_number_locks', { number: numbering.preview })
            : tShell('confirm_number_next')}
      </dd>
    </div>
  ) : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>
            {t(
              isCreditRepair
                ? 'title_credit_repair'
                : isCreditNote
                  ? mode === 'email'
                    ? 'title_credit_email'
                    : 'title_credit_manual'
                  : mode === 'email'
                    ? isQuote
                      ? 'title_quote_email'
                      : 'title_email'
                    : 'title_manual',
            )}
            {/* data-ph-mask: the invoice number is user data */}
            {invoice.invoice_number ? (
              <span data-ph-mask="">{t('title_suffix', { number: invoice.invoice_number })}</span>
            ) : ''}
          </DialogTitle>
          {/* The document as the context line: customer, amount, due date.
              data-ph-mask: all of it is user data. The amount is what the
              mail and the PDF ask for (getAmountToPay): öresavrundning and
              any ROT/RUT deduction applied. */}
          <DialogDescription data-ph-mask="">
            {invoice.customer?.name && <>{invoice.customer.name} · </>}
            {formatCurrency(getAmountToPay(invoice, companySettings).toPay, invoice.currency)}
            {invoice.currency !== 'SEK' && invoice.total_sek && (
              <>{t('description_sek_suffix', { amount: formatCurrency(invoice.total_sek) })}</>
            )}
            {isRealInvoice && !isCreditNote && invoice.due_date && (
              <> · {t('description_due', { date: formatDate(invoice.due_date) })}</>
            )}
          </DialogDescription>
        </DialogHeader>

        {initError ? (
          <LoadError
            title={t('load_failed_title')}
            description={initError}
            onRetry={retryInit}
            className="pt-0"
          />
        ) : !isInitialized ? (
          <LateReveal className="space-y-3 py-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-1/2" />
          </LateReveal>
        ) : (
          <div className="space-y-5">
            {isSandbox && mode === 'email' && (
              <AttnLine tone="info">{t('sandbox_email_off_note', { action: t('mark_as_sent') })}</AttnLine>
            )}
            {!isSandbox && !canEmail && mode === 'email' && (
              <AttnLine tone="info">
                {t.rich('email_quota_used_note', {
                  action: t('mark_as_sent'),
                  link: (chunks) => (
                    <a href="/settings/billing" className="font-medium text-strong underline decoration-foreground/25 underline-offset-[3px] hover:decoration-foreground/60">
                      {chunks}
                    </a>
                  ),
                })}
              </AttnLine>
            )}
            {(payeeGap || payeeRefused) && (
              !isCompanyAdmin && foreignPayee && cashAccountsLoading ? null
              : !isCompanyAdmin && foreignPayee && foreignPayee.options.length > 0 ? (
                <AttnLine>
                  <p>{tPay('foreign_missing', { currency: foreignPayee.currency })}</p>
                  {/* A member may pick an account for this invoice alone,
                      which the editor saves with the draft. */}
                  <Link
                    href={`/invoices/${invoice.id}/edit`}
                    className="mt-1 inline-block font-medium text-strong underline decoration-foreground/25 underline-offset-[3px] hover:decoration-foreground/60"
                  >
                    {t('foreign_payee_choose_in_editor')}
                  </Link>
                </AttnLine>
              ) : (
                <InvoicePaymentDetailsPanel
                  currency={invoice.currency}
                  canEditCompany={isCompanyAdmin}
                  formOpen={payeeRefused}
                  onSaved={handlePayeeSaved}
                />
              )
            )}

            {/* What can stop the send comes before what it does: under the
                booking table it is below the fold, beside a grey button. */}
            <InvoicePartiesNotice
              verdict={partiesVerdict}
              customerId={invoice.customer?.id}
              canEditCompany={isCompanyAdmin}
            />

            {vatCustomer && vatWarnings.length > 0 && (
              <div className="space-y-3">
                <VatTreatmentNotice
                  customer={vatCustomer}
                  lineVatRates={invoiceLineVatRates}
                  onValidated={(result) => {
                    setValidatedCustomer({
                      ...vatCustomer,
                      vat_number: result.vat_number,
                      vat_number_validated: true,
                      vat_number_validated_at: new Date().toISOString(),
                    })
                    onInvoiceChanged?.()
                  }}
                  editHref={`/invoices/${invoice.id}/edit`}
                />
                {needsSwedishVatAcknowledgement && (
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="send-swedish-vat-acknowledged"
                      checked={swedishVatAcknowledged}
                      onCheckedChange={(checked) => setSwedishVatAcknowledged(checked === true)}
                      className="mt-0.5"
                    />
                    <Label htmlFor="send-swedish-vat-acknowledged" className="text-[13px] font-normal leading-5">
                      {tVat('acknowledge_swedish_vat')}
                    </Label>
                  </div>
                )}
              </div>
            )}

            {/* A confirm that creates names the number first; by hand it is
                the only row. data-ph-mask: the number is user data. */}
            {mode !== 'email' && numberRow && (
              <dl className="border-t-hairline text-[13px]" data-ph-mask="">
                {numberRow}
              </dl>
            )}

            {/* Who gets it: the customer, then the fixed copies from the
                settings and the customer card. Convention 7: why they are
                fixed lives behind the "?". Under them what the email says,
                editable for this send as on the editor's Mejl tab. */}
            {mode === 'email' && (
              <div className="text-[13px]" data-ph-mask="">
                <dl className="border-t-hairline">
                  {numberRow}
                  <div className={recipientRowClass}>
                    <dt className="text-muted-foreground">{t('recipient_to_label')}</dt>
                    {/* break-all, not truncate: the whole address shows before the send. */}
                    <dd className="min-w-0 break-all">{customerEmail}</dd>
                    <dd>
                      <HelpPopover>
                        <p>{t('recipient_help_fixed')}</p>
                      </HelpPopover>
                    </dd>
                  </div>
                  {/* Only the copies that exist: "Ingen" twice on every send said nothing. */}
                  {fixedRecipients.cc.length > 0 && (
                    <div className={recipientRowClass}>
                      <dt className="text-muted-foreground">{t('recipient_fixed_cc_label')}</dt>
                      <dd className="col-span-2 min-w-0">{fixedRecipients.cc.join(', ')}</dd>
                    </div>
                  )}
                  {canCustomizeRecipients && fixedRecipients.bcc.length > 0 && (
                    <div className={recipientRowClass}>
                      <dt className="text-muted-foreground">{t('recipient_fixed_bcc_label')}</dt>
                      <dd className="col-span-2 min-w-0">{fixedRecipients.bcc.join(', ')}</dd>
                    </div>
                  )}
                </dl>
                {emailText ? (
                  <EmailTextRows
                    subject={emailText.subject}
                    message={emailText.message}
                    editable={emailText.editable}
                    override={emailOverride}
                    onOverrideChange={setEmailOverride}
                    rowClassName={emailTextRowClass}
                    labelClassName="text-muted-foreground"
                    disabled={isSubmitting}
                  />
                ) : emailTextFailed ? (
                  <p className="pt-2 text-[12px] leading-4 text-muted-foreground">{t('email_text_failed')}</p>
                ) : (
                  <div className={emailTextRowClass} aria-busy="true">
                    <Skeleton className="h-4 w-12" />
                    <Skeleton className="h-4 w-2/3" />
                  </div>
                )}
              </div>
            )}

            <NoMailDomainsNotice recipients={resolvedRecipients} byHand={mode !== 'email'} customerId={invoice.customer?.id} />

            {showAttachments && (
              <InvoiceAttachmentsSection
                target={{ kind: 'invoice', invoiceId: invoice.id }}
                disabled={isSubmitting}
                onBusyChange={setAttachmentsBusy}
              />
            )}

            {/* "Det här bokförs": the verifikat the send books, as a flat
                ledger table. On the accrual book-at-issue path the rows can
                be changed first ("Ändra konteringen"); what the table shows
                is what books, and the primary waits while it does not
                balance. */}
            {showJournalPreview && (
              <section className="space-y-1.5" aria-label={journalLabel}>
                <div className="flex min-h-7 items-center justify-between gap-3">
                  <span className={labelClass}>{journalLabel}</span>
                  {editable && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => setEditingLines((v) => !v)}
                      aria-expanded={editingLines}
                      disabled={isSubmitting}
                      className="-mr-2.5 text-muted-foreground"
                    >
                      {editingLines ? t('edit_lines_done') : t('edit_lines')}
                    </Button>
                  )}
                </div>
                {editable && editingLines ? (
                  <KonteringLinesEditor
                    lines={editLines}
                    accounts={accounts}
                    accountName={(number) => accountNameByNumber.get(number)}
                    onAccountChange={(index, value) => updateLine(index, 'account_number', value)}
                    onAmountChange={(index, field, value) => updateLine(index, field, value)}
                    onAdd={addLine}
                    onRemove={removeLine}
                    labels={{
                      account: t('account_label'),
                      debit: t('debit_label'),
                      credit: t('credit_label'),
                      addRow: t('add_row'),
                      removeRow: t('remove_row'),
                    }}
                  />
                ) : (
                  <div data-ph-mask="">
                    <VoucherLinesTable
                      lines={voucherLineViews(shownLines)}
                      redundantTexts={[voucherDescription]}
                      showTotals
                    />
                  </div>
                )}
                {/* The table's own totals show a balanced entry; this line is for changing it. */}
                {editable && (editingLines || !isBalanced) && (
                  <div className="flex items-center justify-between gap-3 pt-1 text-[12px] leading-4">
                    {isBalanced ? (
                      <span className="text-muted-foreground">{t('lines_balanced')}</span>
                    ) : (
                      <span className="text-destructive">
                        {t('lines_unbalanced', { delta: formatCurrency(Math.abs(totalDebit - totalCredit)) })}
                      </span>
                    )}
                    {editingLines && (
                      <span className="tabular-nums text-muted-foreground">
                        {formatCurrency(totalDebit)} / {formatCurrency(totalCredit)}
                      </span>
                    )}
                  </div>
                )}
              </section>
            )}
            {/* A confirm that creates says it in its consequence, in the
                editor's sentence (convention 10), so not here as well. */}
            {!showJournalPreview && explainText && !createsOnConfirm && (
              <p className="text-[13px] text-muted-foreground">{explainText}</p>
            )}
            {showJournalPreview && opensYear && (
              <p className="text-[13px] text-muted-foreground">
                {t('explain_opens_fiscal_year', { from: opensYear.start, to: opensYear.end })}
              </p>
            )}
            {showJournalPreview && booksBeforePayment && (
              <p className="text-[13px] text-muted-foreground">{t('explain_eu_sale_cash')}</p>
            )}
            {readsRateAtIssue && !!invoice.exchange_rate && (
              <p className="text-[13px] text-muted-foreground">{tForm('rate_pending')}</p>
            )}

            {/* Extra copies for this send only (owner/admin), behind "Fler
                alternativ"; an invalid address keeps them open. */}
            {mode === 'email' && canCustomizeRecipients && (
              <section className="space-y-3">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setMoreOpen((v) => !v)}
                  aria-expanded={moreOpen || !!recipientError}
                  aria-controls="send-invoice-more-options"
                  className="-ml-2.5 text-muted-foreground"
                >
                  {tCommon('more_options')}
                  <ChevronDownIcon
                    className={cn(
                      'h-3.5 w-3.5 transition-transform duration-150',
                      (moreOpen || !!recipientError) && 'rotate-180',
                    )}
                  />
                </Button>
                {(moreOpen || !!recipientError) && (
                  <div id="send-invoice-more-options" className="space-y-3">
                    {/* Own names, an email type and no autofill on each: a
                        browser that fills one address field from a saved
                        suggestion fills every field it takes for email, and a
                        Bcc address must never show up as a visible copy. */}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="invoice-additional-cc">{t('recipient_additional_cc_label')}</Label>
                        <Input
                          id="invoice-additional-cc"
                          name="invoice_additional_cc"
                          type="email"
                          multiple
                          autoComplete="off"
                          value={additionalCcText}
                          onChange={(event) => setAdditionalCcText(event.target.value)}
                          placeholder={t('recipient_additional_placeholder')}
                          aria-invalid={!!recipientError}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="invoice-additional-bcc">{t('recipient_additional_bcc_label')}</Label>
                        <Input
                          id="invoice-additional-bcc"
                          name="invoice_additional_bcc"
                          type="email"
                          multiple
                          autoComplete="off"
                          value={additionalBccText}
                          onChange={(event) => setAdditionalBccText(event.target.value)}
                          placeholder={t('recipient_additional_placeholder')}
                          aria-invalid={!!recipientError}
                        />
                      </div>
                    </div>
                    {recipientError ? (
                      <p className="text-[12px] leading-4 text-destructive" role="alert">{recipientError}</p>
                    ) : (
                      <p className="text-[12px] leading-4 text-muted-foreground">{t('recipient_help_additional')}</p>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        <DialogFooter>
          {footerError ? (
            <DialogConsequence role="alert" className="text-destructive">
              {footerError.title && <span className="font-medium">{footerError.title}.</span>} {footerError.message}
              {footerError.fix && (
                <>
                  {' '}
                  <Link
                    href={footerError.fix.href}
                    className="font-medium text-strong underline decoration-foreground/25 underline-offset-[3px] hover:decoration-foreground/60"
                  >
                    {footerError.fix.label}
                  </Link>
                </>
              )}
            </DialogConsequence>
          ) : (
            consequence && !waitsForDetails && (
              <DialogConsequence>
                {/* data-ph-mask: the customer's address is user data. */}
                <span data-ph-mask="">{consequence}</span>
              </DialogConsequence>
            )
          )}
          <Button
            variant="ghost"
            onClick={handleClose}
            disabled={isSubmitting}
          >
            {t(isCreditNote ? 'later' : 'cancel')}
          </Button>
          <Button
            onClick={handleConfirm}
            loading={isSubmitting}
            disabled={
              !isInitialized ||
              sendUnclear ||
              changedSince ||
              (editable && (!isBalanced || hasOrphanAmounts)) ||
              (mode === 'email' && (isSandbox || !canEmail || !!recipientError || attachmentsBusy)) ||
              waitsForDetails ||
              (createsOnConfirm && (numbering === null || createRefusal !== null))
            }
            title={
              mode === 'email' && isSandbox
                ? t('sandbox_email_off')
                : mode === 'email' && !canEmail
                  ? t('email_quota_used')
                  : undefined
            }
          >
            {t(
              isCreditRepair
                ? 'complete_credit_bookkeeping'
                : isCreditNote
                  ? mode === 'email'
                    ? shouldBookOnIssue
                      ? 'send_credit_note_and_book'
                      : 'send_credit_note'
                    : shouldBookOnIssue
                      ? 'mark_credit_note_sent_and_book'
                      : 'mark_credit_note_sent'
                  : mode === 'email'
                    ? shouldBookOnIssue
                      ? 'send_invoice_and_book'
                      : isQuote
                        ? 'send_quote'
                        : 'send_invoice'
                    : shouldBookOnIssue
                      ? 'mark_as_sent_and_book'
                      : 'mark_as_sent',
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
