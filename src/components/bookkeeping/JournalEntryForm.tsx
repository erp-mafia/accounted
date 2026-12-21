'use client'

import { sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogConsequence, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { AttnLine } from '@/components/ui/attn-line'
import {
  BackspaceIcon,
  BookmarkIcon,
  CalendarIcon,
  ChatBubbleLeftIcon,
  ExclamationTriangleIcon,
  HashtagIcon,
  InboxIcon,
  LockClosedIcon,
  SpinnerIcon,
} from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { JournalEntryReviewContent } from '@/components/bookkeeping/JournalEntryReviewContent'
import DocumentUploadZone from '@/components/bookkeeping/DocumentUploadZone'
import InboxDocumentPicker, { type AvailableInboxDoc } from '@/components/bookkeeping/InboxDocumentPicker'
import UnderlagFileRow from '@/components/transactions/UnderlagFileRow'
import { KonteringLinesEditor } from '@/components/bookkeeping/KonteringLinesEditor'
import AccountHistoryDialog from '@/components/bookkeeping/AccountHistoryDialog'
import { LineVatCodeBadge, LineVatCodeMenu } from '@/components/bookkeeping/LineVatCodeMenu'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { loadBasCatalog, type CatalogAccount } from '@/lib/bookkeeping/bas-catalog-client'
import TemplateApplyButton from '@/components/bookkeeping/TemplateApplyButton'
import { deriveTemplateLinesFromBooking, templateAccountNames } from '@/lib/bookkeeping/template-library'
import { sourceTypeForTemplateCategory } from '@/lib/bookkeeping/template-source-type'
import { TemplateForm } from '@/components/settings/TemplateForm'
import CreatePeriodDialog from '@/components/bookkeeping/CreatePeriodDialog'
import { useAccounts, useCompanySettings, useFiscalPeriods } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { ActivateAccountsDialog } from '@/components/bookkeeping/ActivateAccountsDialog'
import { AddAccountDialog } from '@/components/bookkeeping/AddAccountDialog'
import { splitCreateAccountPrefill } from '@/lib/bookkeeping/create-account-prefill'
import DuplicateBookingDialog, { type DuplicateMatchTransaction } from '@/components/transactions/DuplicateBookingDialog'
import { useVoucherDate, type CreatedVoucher } from '@/components/bookkeeping/use-voucher-run'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import NoDocRequiredChoice from '@/components/bookkeeping/NoDocRequiredChoice'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { Skeleton } from '@/components/ui/skeleton'
import {
  useSubmitWithAccountActivation,
  throwOnStructuredError,
} from '@/lib/hooks/use-submit-with-account-activation'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  linkDocuments,
  formatFailedDocumentNames,
  type DocumentLinkFailure,
} from '@/lib/documents/link-documents'
import { underlagLinkTargets } from '@/components/transactions/review-underlag'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { roundOre, formatAmountInput } from '@/lib/money'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { balancingProposalSide } from '@/lib/bookkeeping/kontering-amount-entry'
import { buildVoucherSeriesOptions, formatVoucher, resolveDefaultSeriesForSource } from '@/lib/bookkeeping/voucher-series-resolver'
import { bookedEntryOf, type BookedEntry } from '@/lib/bookkeeping/booking-answer'
import { resolveFxLineSlot } from '@/lib/bookkeeping/fx-line-slot'
import {
  isBlankVoucherRow,
  isVoucherSubmitChord,
  resolveVoucherEnter,
  resolveVoucherSubmitChord,
  type VoucherEnterAction,
} from '@/lib/bookkeeping/voucher-enter-key'
import { fiscalYearShortName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { lastPostedMonth, rememberPostedMonth, voucherDateNotice } from '@/lib/bookkeeping/voucher-date-notice'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import {
  foldGeneratedVatLines,
  groupVoucherLinesWithVatCodes,
  vatCodeAfterAccountChange,
  vatCodeConflictAccounts,
  vatCodeRuleForAccount,
  withPurchaseVatCode,
  type PurchaseVatCode,
  type VoucherLineVatCode,
  type VoucherLineVatRate,
} from '@/lib/bookkeeping/voucher-line-vat-code'
import {
  domesticVatAfterAccountChange,
  domesticVatBeforeAccountChange,
  domesticVatKind,
  domesticVatStates,
  pickDomesticVat,
  saleVatRateOfAccount,
} from '@/lib/bookkeeping/voucher-line-domestic-vat'
import { isNotVatRegistered } from '@/lib/bookkeeping/vat-registration'
import { useUnsavedChanges } from '@/lib/hooks/use-unsaved-changes'
import { useCompany } from '@/contexts/CompanyContext'
import type { UploadedFile } from '@/components/bookkeeping/DocumentUploadZone'
import { CURRENCIES, type CreateJournalEntryLineInput, type FiscalPeriod, type JournalEntrySourceType, type Currency, type BookingTemplateLibrary, type BookingTemplateCategory } from '@/types'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { NEEDS_DOC_SOURCE_TYPES } from '@/lib/worklist/types'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

const CURRENCY_OPTIONS: { value: Currency; label: string }[] = CURRENCIES.map((c) => ({ value: c, label: c }))

export interface FormLine {
  account_number: string
  debit_amount: string
  credit_amount: string
  line_description: string
  currency?: string
  amount_in_currency?: number
  exchange_rate?: number
  /** Pass-through only (set via API/MCP, never edited in this form): edit
   *  mode replaces all lines, so dropping it would strip the stored code. */
  tax_code?: string | null
  /** SIE dimension map {sie_dim_no: object_code}, e.g. {"1":"KS01","6":"P001"}. */
  dimensions?: Record<string, string>
  /** The momskod chosen for the line (crm#1096): a reverse-charge purchase whose
   *  fiktiv-moms and basis lines are generated under it, null when switched
   *  off, unset when the line follows its account (lib/bookkeeping/voucher-
   *  line-vat-code.ts). Never sent: the generated lines are what the
   *  declaration reads. */
  vat_code?: VoucherLineVatCode | null
  /** The purchase's own cost row, the one `purchaseVatCode` is laid on. Never sent. */
  role?: 'cost'
}

interface Props {
  /** Fired after a verifikat is posted or saved as draft, with what the next blank one takes over. */
  onCreated?: (created: CreatedVoucher) => void
  /** Called with the new entry's id and what the booking door answered about it. */
  onEntryCreated?: (entryId: string, booked: BookedEntry) => void
  initialLines?: FormLine[]
  /** The omvänd moms the purchase being booked carries (the Inkorg's plan): on
   *  its cost row and the cost accounts typed beside it until the person
   *  chooses (withPurchaseVatCode). Read once, as initialLines is: an answer
   *  that comes later must not change a verifikat under review. */
  purchaseVatCode?: PurchaseVatCode | null
  /**
   * The row of initialLines whose account the person chose before the form
   * opened (a bank row's account picked in the category picker). Once the
   * chart and the VAT registration are known it gets that account's own
   * moms, as choosing the account in the form gives it
   * (domesticVatAfterAccountChange). Read once, as initialLines is.
   */
  chosenAccountRow?: number
  initialDate?: string
  initialDescription?: string
  initialNotes?: string
  initialVoucherSeries?: string
  /** Open on the date of the last verifikat in the series when that is where the person is (useVoucherDate). */
  suggestDate?: boolean
  /** The verifikat made just before this one (useVoucherRun): its date and picked series stay. */
  previousVoucher?: CreatedVoucher | null
  sourceType?: JournalEntrySourceType
  sourceId?: string
  submitUrl?: string
  embedded?: boolean
  /** Render without the Card chrome (e.g. inside a dialog) but keep the full
   *  non-embedded field set (series, notes, documents, voucher hint). */
  bare?: boolean
  /** The form sits on a page (the booking screen), not in a dialog: the
   *  verifikat header has no raised box of its own (Stil v3: no cards inside
   *  the panel), only a hairline under it, so its fields share the rows' left
   *  edge. */
  onPage?: boolean
  /** Edit an existing DRAFT in place: the form PATCHes this entry instead of
   *  creating a new one. Only the draft's header + lines are updated. */
  editEntryId?: string
  /** Edit mode: hydrate the currency picker + FX fields from the stored draft
   *  so a foreign-currency draft is not displayed (and resaved) as SEK. */
  initialCurrency?: Currency
  initialExchangeRate?: number
  initialForeignAmount?: number
  /** Fired after a successful draft edit (editEntryId path). */
  onUpdated?: () => void
  /** The bank transaction being booked (set by TransactionBookingDialog).
   *  Enables the duplicate guard's "Matcha mot verifikatet" action for
   *  ledger-only voucher candidates. */
  /**
   * Extra keys for the submit body, for endpoints that need something this
   * form does not model. The invoice-inbox book-direct route needs
   * transaction_id to book the underlag against its bank line; without it the
   * entry posts standalone and the match is cleared.
   */
  extraBody?: Record<string, unknown>
  duplicateMatchTransaction?: DuplicateMatchTransaction
  /** Embedded variant only: show the series picker anyway. The series is
   *  seeded from the server (source type + cash account override) so the
   *  dialog and the booking route can never disagree. */
  seriesPicker?: boolean
  /** Bank account the entry is booked from; its voucher_series override
   *  (Inställningar → Bokföring) seeds the picker. */
  cashAccountId?: string | null
  /** Documents the host holds as the entry's underlag until the booking links
   *  them (the bank row's uploads and inkorg picks). With the company's
   *  receipts series set, a receipt underlag moves the picker's default to it
   *  until the person picks a series. The standalone form reads its own
   *  uploads instead. */
  underlagDocumentIds?: readonly string[]
  /** Fired after the duplicate guard's match action links the transaction to
   *  the existing voucher (no new entry was created). */
  onDuplicateMatched?: (journalEntryId: string) => void
  /** Fired on mount and whenever the form gains or loses unsaved input, so a
   *  host dialog can let Escape close it only while nothing would be lost. */
  onHasContentChange?: (hasContent: boolean) => void
  /** Fired on mount and whenever the attached files change (a drop, a
   *  finished upload, a removal, the reset after a save), so a host dialog
   *  can show the underlag beside the rows. The form keeps the list. */
  onUploadedFilesChange?: (files: UploadedFile[]) => void
  /** The same for the documents picked from the inbox ("Välj från
   *  Inkorgen"), which the form links with the uploads once the verifikat
   *  exists. */
  onPickedInboxDocsChange?: (docs: AvailableInboxDoc[]) => void
  /** A wider surface that also takes a dropped file for the form's own
   *  upload zone (the booking screen: a drop anywhere on the page). */
  uploadDropSurfaceRef?: React.RefObject<HTMLElement | null>
  /** One line just above the action row, from what the form is about to
   *  book (the booking screen: the checks against the underlag). */
  beforeActions?: (draft: { date: string; lines: FormLine[] }) => React.ReactNode
}

const BLANK_LINE: FormLine = { account_number: '', debit_amount: '', credit_amount: '', line_description: '' }

/** The header's columns: date (when shown), description, series (when shown). Literal classes for Tailwind. */
function headerColumns(date: boolean, series: boolean): string {
  if (date && series) return 'sm:grid-cols-[9.5rem_minmax(0,1fr)_14rem]'
  if (date) return 'sm:grid-cols-[9.5rem_minmax(0,1fr)]'
  if (series) return 'sm:grid-cols-[minmax(0,1fr)_14rem]'
  return ''
}

/**
 * What the form holds, for the leave warning and Rensa: its texts and every
 * row that says something (the trailing blank row says nothing).
 */
function formContentKey(description: string, notes: string, lines: FormLine[]): string {
  return JSON.stringify([
    description,
    notes,
    lines
      .filter((l) => !isBlankVoucherRow(l) || l.line_description !== '')
      .map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description]),
  ])
}
const BLANK_FORM_CONTENT = formContentKey('', '', [])

/** Source types whose verifikat show "Underlag saknas" until one is attached or waived. */
const NEEDS_DOC = new Set<string>(NEEDS_DOC_SOURCE_TYPES)

export default function JournalEntryForm({
  onCreated,
  onEntryCreated,
  initialLines,
  purchaseVatCode: initialPurchaseVatCode = null,
  chosenAccountRow,
  initialDate,
  initialDescription,
  initialNotes,
  initialVoucherSeries: givenVoucherSeries,
  suggestDate = false,
  previousVoucher = null,
  sourceType,
  sourceId,
  submitUrl,
  embedded,
  bare,
  onPage = false,
  editEntryId,
  initialCurrency,
  initialExchangeRate,
  initialForeignAmount,
  onUpdated,
  extraBody,
  duplicateMatchTransaction,
  seriesPicker,
  cashAccountId,
  underlagDocumentIds,
  onDuplicateMatched,
  onHasContentChange,
  onUploadedFilesChange,
  onPickedInboxDocsChange,
  uploadDropSurfaceRef,
  beforeActions,
}: Props) {
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const { company } = useCompany()
  const t = useTranslations('journal_form')
  // Reused only for the bilingual entity-type labels the shared TemplateForm
  // expects (matches BookingTemplatesPanel); the form itself already pulls its
  // copy from this namespace.
  const tTpl = useTranslations('settings_booking_templates')
  const locale = useLocale()
  // Session-cached reference data (lib/reference-data): seeded by the
  // dashboard layout, so the period select, the account picker and the
  // settings-driven defaults render populated on the first paint instead of
  // after four round trips, and re-opening the dialog costs no requests.
  const { periods } = useFiscalPeriods()
  // The year picked in the sidebar: what the date is held against, never what
  // decides the period (the date does).
  const { period: workingPeriod } = useFiscalScope()
  const { settings: companySettings } = useCompanySettings()
  const [selectedPeriod, setSelectedPeriod] = useState('')
  const [description, setDescription] = useState(initialDescription ?? '')
  const [notes, setNotes] = useState(initialNotes ?? '')
  const [showNotes, setShowNotes] = useState(false)
  // Dimension tagging (kostnadsställe/projekt). The affordances render only
  // when company_settings.dimensions_enabled: a UI-visibility gate; lines
  // that already carry dimensions (e.g. a draft being edited) still round-trip
  // untouched when the toggle is off.
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [showDims, setShowDims] = useState(false)
  // Header-level default dims ("gäller alla rader"). The per-row maps on
  // `lines` are the ONE source of truth: this state only drives the header
  // comboboxes; setHeaderDimension writes the default through to the rows.
  const [headerDims, setHeaderDims] = useState<Record<string, string>>({})
  // Which row's dimension popover is open, and its container
  // for the outside-click close.
  const [dimPopoverRow, setDimPopoverRow] = useState<number | null>(null)
  const dimPopoverRef = useRef<HTMLDivElement | null>(null)
  const [lines, setLines] = useState<FormLine[]>(
    initialLines ?? [{ ...BLANK_LINE }, { ...BLANK_LINE }]
  )
  const [purchaseVatCode] = useState(initialPurchaseVatCode)
  const initialVoucherSeries = givenVoucherSeries ?? previousVoucher?.chosenSeries ?? undefined
  const [voucherSeries, setVoucherSeries] = useState(initialVoucherSeries ?? 'A')
  // Embedded forms show the picker only on request (bank transaction dialog).
  const showSeries = !embedded || !!seriesPicker
  // Whether voucherSeries is authoritative. The standalone form seeds it from
  // company settings; the embedded picker asks the server once (source type +
  // cash account override) and marks it resolved, or when the user picks. Until
  // then the submit omits voucher_series so the route resolves it itself: an
  // unresolved 'A' must never override the bank account's own series.
  const [seriesResolved, setSeriesResolved] = useState(!embedded)
  // The series the person chose in the picker, null until they do: the
  // receipts series below never moves their pick, and the next verifikat keeps
  // it (never one a mall set after it).
  const [pickedSeries, setPickedSeries] = useState<string | null>(null)
  // The source_type the entry will be committed with. Seeded from the prop
  // (undefined -> 'manual' for the standalone form). Applying a booking template
  // whose category maps to a dedicated source type (e.g. VAT -> vat_settlement)
  // flips this so the entry lands in that type's configured voucher series.
  const [effectiveSourceType, setEffectiveSourceType] = useState<JournalEntrySourceType>(
    sourceType ?? 'manual',
  )
  // Cache of the company's series config so template routing can re-resolve the
  // default series without re-fetching /api/settings. Populated by the settings
  // effect below.
  const seriesMapRef = useRef<Record<string, string> | null>(null)
  // Whether the standalone form's series is the receipts series it set (and
  // so goes back to the type's default when the receipt is gone).
  const receiptSeriesAppliedRef = useRef(false)
  const defaultSeriesRef = useRef<string>('A')
  // Mirror of effectiveSourceType for the settings-fetch callback: if a template
  // routed the source type before /api/settings resolved, the late callback must
  // re-apply the series for the ROUTED type, not the mount-time base (otherwise
  // the entry submits as vat_settlement in the manual series).
  const effectiveSourceTypeRef = useRef<JournalEntrySourceType>(sourceType ?? 'manual')
  const [nextVoucherNumber, setNextVoucherNumber] = useState<number | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Booking-time duplicate guard (TRANSACTION_BOOK_POSSIBLE_DUPLICATE): the
  // /book endpoint flags an already-booked sibling sharing date+amount+account.
  // Surface it and let the user book anyway. The override is bound to the
  // reviewed candidate via a ref the next submit reads: force is sent ONLY on
  // that retry, never on a normal submit or to the manual journal-entry endpoint.
  const [duplicateCandidate, setDuplicateCandidate] = useState<BookedDuplicateCandidate | null>(null)
  const forceDuplicateRef = useRef<{ force: true; expected_duplicate_journal_entry_id: string } | null>(null)
  // Booking-time voucher warnings (VOUCHER_NEEDS_CONFIRMATION): shown in a
  // dialog; "Bokför ändå" resends with the codes in acknowledged_warnings,
  // and with the duplicate override of the attempt that met them, if any.
  const [voucherWarnings, setVoucherWarnings] = useState<VoucherWarning[] | null>(null)
  const acknowledgedWarningsRef = useRef<{ acknowledged_warnings: string[] } | null>(null)
  const warningsForceRef = useRef<{ force: true; expected_duplicate_journal_entry_id: string } | null>(null)
  const [showReview, setShowReview] = useState(false)
  const [isSavingDraft, setIsSavingDraft] = useState(false)
  const chosenSeries = pickedSeries ?? previousVoucher?.chosenSeries ?? null
  const saveAsDraftRef = useRef(false)
  const [showNoDocWarning, setShowNoDocWarning] = useState(false)
  // "Inget underlag krävs" in the no-underlag step: off until the person
  // turns it on, so a verifikat that needs a receipt never leaves the
  // missing-underlag list by default. Sent with the posting only.
  const [noDocRequired, setNoDocRequired] = useState(false)
  const [noDocReason, setNoDocReason] = useState('')
  // The what's-missing lines render only after a submit attempt (error-on-
  // submit), never as standing chrome on an empty form. The buttons stay
  // enabled so the attempt can happen; the handlers gate on validity.
  const [showValidationHints, setShowValidationHints] = useState(false)
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([])
  // Underlag already in the inbox, picked instead of uploaded again (the same
  // choice a bank-row booking offers): held until the verifikat exists, then
  // linked with the uploads, which takes the item out of the active inbox.
  const [pickedInboxDocs, setPickedInboxDocs] = useState<AvailableInboxDoc[]>([])
  const [inboxPickerOpen, setInboxPickerOpen] = useState(false)
  // Finished uploads and inbox picks: what the verifikat gets as underlag.
  const attachedUnderlagCount =
    uploadedFiles.filter((f) => f.status === 'uploaded').length + pickedInboxDocs.length
  // "Inget underlag krävs" is offered where this form creates the verifikat
  // through the manual journal-entry door (not a draft edit, a bank row or
  // another door that answers its own way), for a source type that needs
  // underlag, while none is attached.
  const offerNoDocChoice =
    !embedded &&
    !editEntryId &&
    !submitUrl &&
    NEEDS_DOC.has(effectiveSourceType) &&
    attachedUnderlagCount === 0
  const sendNoDocRequired = offerNoDocChoice && noDocRequired
  // The receipts series (Inställningar > Bokföring, Kvitton;
  // lib/bookkeeping/receipt-voucher-series.ts): until the person picks a
  // series, an underlag that is a receipt moves the default to it. What the
  // underlag is, the server says (the next-number route reads its type), so
  // the series shown is the series posted. Null while it cannot apply: no
  // receipts series set (nothing is asked, as before it existed), a draft
  // being edited, no picker, or a series the person picked.
  const receiptSeriesSet = /^[A-Z]$/.test(companySettings?.receipt_voucher_series ?? '')
  const heldUnderlagIds = embedded
    ? [...(underlagDocumentIds ?? [])]
    : [
        ...uploadedFiles.flatMap((f) => (f.status === 'uploaded' && f.id ? [f.id] : [])),
        ...pickedInboxDocs.map((d) => d.document_id),
      ]
  const receiptUnderlagKey =
    receiptSeriesSet && showSeries && !editEntryId && pickedSeries === null && !previousVoucher?.chosenSeries
      ? heldUnderlagIds.sort().slice(0, 20).join(',')
      : null
  // The bank row being booked: its pinned document and matched inbox items
  // are underlag the server reads itself.
  const receiptRowId = embedded && sourceType === 'bank_transaction' ? (sourceId ?? null) : null
  const { accounts, isLoading: accountsLoading, error: accountsError } = useAccounts()
  // Chart row per account number: what a line's momskod may be follows the
  // account's own momskod (crm#1096). Until the chart is known no line takes
  // one, so a momskod never books against a guessed account rule.
  const accountByNumber = useMemo(
    () => new Map(accounts.map((a) => [a.account_number, a])),
    [accounts],
  )
  const chartReady = !accountsLoading && !(accountsError && accounts.length === 0)
  const vatRowOf = useMemo(
    () => (chartReady ? (accountNumber: string) => accountByNumber.get(accountNumber) : null),
    [chartReady, accountByNumber],
  )
  // A company without VAT registration books no svensk moms (vat-registration.ts), so
  // its Moms menu offers the reverse charge alone.
  const domesticVatRowOf = isNotVatRegistered(companySettings?.vat_registered) ? null : vatRowOf
  // Full BAS catalogue (static reference data, fetched once per session). Lets
  // the account picker surface standard accounts the company hasn't activated
  // yet; picking one activates it at commit via the existing rail.
  const [catalog, setCatalog] = useState<CatalogAccount[]>([])
  const [entryCurrency, setEntryCurrency] = useState<Currency>(initialCurrency ?? 'SEK')
  const [exchangeRate, setExchangeRate] = useState(initialExchangeRate != null ? String(initialExchangeRate) : '')
  const [isFetchingRate, setIsFetchingRate] = useState(false)
  const [foreignAmount, setForeignAmount] = useState(initialForeignAmount != null ? String(initialForeignAmount) : '')
  const [periodMismatch, setPeriodMismatch] = useState<'no_period' | 'wrong_period' | null>(null)
  const [showCreatePeriod, setShowCreatePeriod] = useState(false)
  const [showClearConfirm, setShowClearConfirm] = useState(false)
  // "Spara som mall": derive a reusable template from the current kontering and
  // hand it to the shared TemplateForm (create mode). Amounts become ratios/VAT
  // rates so the mall re-computes when applied to a fresh amount later.
  const [showSaveTemplate, setShowSaveTemplate] = useState(false)
  // Month (YYYY-MM) of the voucher booked before this one, read when the form
  // opens: every verifikat gets a new form, so the form cannot hold it itself.
  const [previousMonth, setPreviousMonth] = useState(() => lastPostedMonth(company?.id))
  // Per-account saldo as of entryDate, keyed by account_number.
  // undefined = not fetched, null = fetch in flight, 'unknown' = no balance
  // could be read (shown as no figure, never as 0).
  const [accountBalances, setAccountBalances] = useState<Record<string, number | null | 'unknown'>>({})
  // The date the figures in accountBalances were read for.
  const saldoReadFor = useRef<string | null>(null)
  // The account whose saldo figure was clicked, and whose posted lines the
  // account-history dialog shows.
  const [saldoHistoryAccount, setSaldoHistoryAccount] = useState<string | null>(null)
  // Inline account-creation: which line triggered the dialog, and what the
  // user typed in the combobox so we can prefill the dialog.
  const [creatingAccountForLine, setCreatingAccountForLine] = useState<number | null>(null)
  const [createAccountPrefill, setCreateAccountPrefill] = useState<string>('')
  // Per-row refs to the account/debit/credit inputs so the keyboard flow can
  // advance focus with Enter: konto → debet → kredit → nästa rads konto.
  const accountRefs = useRef<(HTMLInputElement | null)[]>([])
  const debitRefs = useRef<(HTMLInputElement | null)[]>([])
  const creditRefs = useRef<(HTMLInputElement | null)[]>([])
  // Confirm button in the inline (bare) review, focused on open so Enter posts.
  const bareConfirmRef = useRef<HTMLButtonElement>(null)

  const isForeign = entryCurrency !== 'SEK'
  // A bank row's date is the row's: the header shows no date field for it.
  const showHeaderDate = !(embedded && initialDate)

  const isUploading = uploadedFiles.some((f) => f.status === 'uploading')
  const pickFromInbox = (
    <Button
      variant="ghost"
      onClick={() => setInboxPickerOpen(true)}
      disabled={!canWrite}
      title={!canWrite ? t('read_only_tooltip') : undefined}
    >
      <InboxIcon className="h-4 w-4" aria-hidden="true" />
      {t('attachments_pick_inbox')}
    </Button>
  )

  // Unsaved input is a change from how the form opened, or a file: a bank
  // row's prefilled lines or a copied verifikat are not the person's input,
  // so leaving one untouched asks nothing and offers nothing to clear.
  const contentKey = formContentKey(description, notes, lines)
  const [openedWith, setOpenedWith] = useState(contentKey)
  const contentTyped = contentKey !== openedWith
  const hasContent = contentTyped || uploadedFiles.length > 0 || pickedInboxDocs.length > 0
  const { entryDate, chooseDate, holdDate, sameAs: dateSameAs } = useVoucherDate({
    initialDate,
    suggest: suggestDate && !initialDate && !editEntryId,
    previous: previousVoucher,
    series: voucherSeries,
    pickedSeries,
    started: contentTyped,
    held: showReview || isSubmitting || isSavingDraft,
  })
  useUnsavedChanges(hasContent)
  useEffect(() => {
    onHasContentChange?.(hasContent)
  }, [hasContent, onHasContentChange])
  useEffect(() => {
    onUploadedFilesChange?.(uploadedFiles)
  }, [uploadedFiles, onUploadedFilesChange])
  useEffect(() => {
    onPickedInboxDocsChange?.(pickedInboxDocs)
  }, [pickedInboxDocs, onPickedInboxDocsChange])

  // Resolve + set the default voucher series for a source type from the cached
  // company config: prefer the per-source-type mapping, fall back to the legacy
  // default_voucher_series, then to 'A'. Reads refs (stable), so it can run both
  // on load and when template application changes the source type.
  const applySeriesForSourceType = useCallback((st: JournalEntrySourceType) => {
    const perSource = resolveDefaultSeriesForSource(seriesMapRef.current, st)
    setVoucherSeries(perSource !== 'A' ? perSource : defaultSeriesRef.current || 'A')
  }, [])

  // The series picker: the Swedish presets first, then every other letter
  // A-Z. Names come from the company's own voucher_series_labels, preset
  // text as fallback.
  const seriesLabels = companySettings?.voucher_series_labels ?? null
  const seriesOptions = useMemo(
    () => buildVoucherSeriesOptions(seriesLabels),
    [seriesLabels],
  )

  useEffect(() => {
    loadBasCatalog().then(setCatalog).catch(() => {/* search degrades to the active chart */})
  }, [])

  // Company settings seed the default voucher series for the standalone form:
  // prefer the per-source-type mapping when present; fall back to the legacy
  // default_voucher_series, then to 'A'. In edit mode the draft's own series
  // is pre-filled, and a caller's initialVoucherSeries is the form's default
  // (the order dialog's store series): never override either from the company
  // defaults. (dimensions_
  // enabled, which gates the tagging affordances in all modes incl. the
  // TransactionBookingDialog embed, is derived directly above.)
  useEffect(() => {
    if (!companySettings) return
    seriesMapRef.current =
      (companySettings.default_voucher_series_per_source_type as Record<string, string> | null) ?? null
    defaultSeriesRef.current = companySettings.default_voucher_series || 'A'
    if (!embedded && !editEntryId && !initialVoucherSeries && !receiptSeriesAppliedRef.current) {
      applySeriesForSourceType(effectiveSourceTypeRef.current)
    }
  }, [companySettings, embedded, sourceType, editEntryId, initialVoucherSeries, applySeriesForSourceType])

  // Auto-select the period matching the entry date (on load and whenever the
  // date changes). With no match, fall back to the newest period only when
  // nothing is selected yet, and flag the mismatch either way.
  useEffect(() => {
    if (periods.length === 0) return
    const match = periods.find(
      (p) => entryDate >= p.period_start && entryDate <= p.period_end
    )
    if (match) {
      setSelectedPeriod(match.id)
      setPeriodMismatch(null)
    } else {
      setSelectedPeriod((current) => current || periods[0].id)
      setPeriodMismatch('no_period')
    }
  }, [entryDate, periods])

  // Earliest fiscal period, for the pre-FY affordance in the no_period block:
  // a date before the company's first rakenskapsar (e.g. the aktiekapital
  // deposit paid in before the Bolagsverket registration) must not lead to
  // creating a pre-registration year. The correct remedy per BFL is to book
  // the event on the first fiscal year's first day, so we offer exactly that
  // when the earliest period is open and unlocked (issue #1825).
  const preFyClampTarget = useMemo(() => {
    const earliest = periods.reduce<FiscalPeriod | null>(
      (min, p) => (min === null || p.period_start < min.period_start ? p : min),
      null,
    )
    if (!earliest) return null
    if (entryDate >= earliest.period_start) return null
    if (earliest.is_closed || earliest.locked_at) return null
    return earliest
  }, [periods, entryDate])

  // Preview the upcoming voucher number for the selected period + series.
  // Read-only hint; the actual number is reserved atomically at commit time,
  // so this may shift by one if another entry lands first.
  useEffect(() => {
    if (!showSeries || !entryDate || !voucherSeries) {
      setNextVoucherNumber(null)
      return
    }
    let cancelled = false
    // Keyed on the entry date rather than the resolved period so the preview
    // fires as soon as the series is known: the route resolves the period
    // from the date itself, which is exactly how selectedPeriod is derived.
    // Before the embedded picker is resolved, ask by source type + cash
    // account instead of by series: the route answers with the series the
    // booking would actually get, and that seeds the picker.
    const qs = new URLSearchParams({ date: entryDate })
    if (seriesResolved) {
      qs.set('series', voucherSeries)
    } else {
      if (sourceType) qs.set('source_type', sourceType)
      if (cashAccountId) qs.set('cash_account_id', cashAccountId)
      // The underlag, only while the receipts series can apply: the answer
      // is then the series the receipt takes, behind the bank account's own.
      if (receiptUnderlagKey !== null) {
        if (receiptRowId) qs.set('transaction_id', receiptRowId)
        if (receiptUnderlagKey) qs.set('document_ids', receiptUnderlagKey)
      }
    }
    fetch(`/api/bookkeeping/voucher-sequences/next?${qs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled) return
        const next = body?.data?.next
        setNextVoucherNumber(typeof next === 'number' ? next : null)
        if (!seriesResolved && body) {
          const resolved = body?.data?.series
          if (typeof resolved === 'string' && /^[A-Z]$/.test(resolved)) {
            setVoucherSeries(resolved)
          }
          setSeriesResolved(true)
        }
      })
      .catch(() => {
        if (!cancelled) setNextVoucherNumber(null)
      })
    return () => {
      cancelled = true
    }
  }, [showSeries, seriesResolved, entryDate, voucherSeries, sourceType, cashAccountId, receiptUnderlagKey, receiptRowId])

  // Embedded (the bank row's booking): the underlag changed before the person
  // picked a series, so the server is asked again, as when the form opened.
  // The picker keeps its series, and the submit keeps sending it, until the
  // answer arrives (and when none does): the series shown is the series posted.
  const askedUnderlagRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!embedded) return
    const asked = askedUnderlagRef.current
    askedUnderlagRef.current = receiptUnderlagKey
    if (asked === undefined || receiptUnderlagKey === null || asked === receiptUnderlagKey) return
    // Not resolved yet: the first ask, keyed on the underlag, is still to come.
    if (!seriesResolved) return
    let cancelled = false
    const qs = new URLSearchParams()
    if (sourceType) qs.set('source_type', sourceType)
    if (cashAccountId) qs.set('cash_account_id', cashAccountId)
    if (receiptRowId) qs.set('transaction_id', receiptRowId)
    if (receiptUnderlagKey) qs.set('document_ids', receiptUnderlagKey)
    fetch(`/api/bookkeeping/voucher-sequences/next?${qs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled) return
        const series = body?.data?.series
        if (typeof series === 'string' && /^[A-Z]$/.test(series)) setVoucherSeries(series)
      })
      .catch(() => {
        // The series stays as shown, and is what the submit sends.
      })
    return () => {
      cancelled = true
    }
  }, [embedded, receiptUnderlagKey, seriesResolved, sourceType, cashAccountId, receiptRowId])

  // Standalone: the form's own uploads. The picker's default is the receipts
  // series while every upload is a receipt, and goes back to the type's
  // default (or the caller's initialVoucherSeries) when that stops being true.
  useEffect(() => {
    if (embedded || receiptUnderlagKey === null) return
    const backToType = () => {
      if (!receiptSeriesAppliedRef.current) return
      receiptSeriesAppliedRef.current = false
      if (initialVoucherSeries) setVoucherSeries(initialVoucherSeries)
      else applySeriesForSourceType(effectiveSourceTypeRef.current)
    }
    if (receiptUnderlagKey === '') {
      backToType()
      return
    }
    let cancelled = false
    const qs = new URLSearchParams({ source_type: effectiveSourceType, document_ids: receiptUnderlagKey })
    fetch(`/api/bookkeeping/voucher-sequences/next?${qs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled || !body) return
        const series = body?.data?.series
        if (body?.data?.receipt === true && typeof series === 'string' && /^[A-Z]$/.test(series)) {
          receiptSeriesAppliedRef.current = true
          setVoucherSeries(series)
        } else {
          backToType()
        }
      })
      .catch(() => {
        // The default stays as it is: the type's series.
      })
    return () => {
      cancelled = true
    }
  }, [embedded, receiptUnderlagKey, effectiveSourceType, initialVoucherSeries, applySeriesForSourceType])

  // Fetch exchange rate from Riksbanken when currency changes
  const fetchRate = useCallback(async (currency: Currency) => {
    if (currency === 'SEK') return
    setIsFetchingRate(true)
    try {
      const res = await fetch(`/api/currency/rate?currency=${currency}&date=${entryDate}`)
      if (res.ok) {
        const { data } = await res.json()
        if (data?.rate) {
          setExchangeRate(String(data.rate))
        }
      }
    } catch {
      // Non-critical: user can enter rate manually
    } finally {
      setIsFetchingRate(false)
    }
  }, [entryDate])

  // Edit mode hydrates the draft's STORED rate: the mount-time fetch must not
  // replace it with today's rate, or a text-only edit would silently save a
  // different FX rate. Fetch only after the user changes currency (or date).
  const skipInitialRateFetch = useRef(initialExchangeRate != null)
  useEffect(() => {
    if (entryCurrency !== 'SEK') {
      if (skipInitialRateFetch.current) {
        skipInitialRateFetch.current = false
        return
      }
      fetchRate(entryCurrency)
    }
  }, [entryCurrency, fetchRate])

  // Stable key of selected account numbers across all lines, sorted + deduped.
  // Only valid 4-digit BAS account numbers are included.
  const accountsKey = useMemo(
    () =>
      Array.from(
        new Set(lines.map((l) => l.account_number).filter((a) => ACCOUNT_NUMBER_RE.test(a)))
      )
        .sort()
        .join(','),
    [lines]
  )

  // Fetch per-account saldo as of entryDate for the accounts currently on the
  // form. The fetched value is always "saldo before this entry"; the render
  // layer adds the typed draft amounts on top (draftDeltas) so the column
  // shows where the account is heading.
  useEffect(() => {
    if (!accountsKey) {
      setAccountBalances({})
      return
    }
    const accountList = accountsKey.split(',')
    // A balance the form could not read shows no figure, never 0: a 0 beside
    // an account reads as an empty account to the person about to book
    // against it.
    const unknown = () => Object.fromEntries(accountList.map((a) => [a, 'unknown' as const]))
    // A date still being typed (a cleared field, a year short of four digits)
    // has no balance to ask for.
    if (!isSaneDateString(entryDate)) {
      setAccountBalances(unknown())
      return
    }
    // Carry forward a balance already read on this same date (the accounts
    // changed, the date did not) so the value doesn't blank out on re-fetch;
    // the rest load (null). A figure read for another date never stands as
    // this date's.
    const sameDate = saldoReadFor.current === entryDate
    setAccountBalances((prev) => {
      const next: Record<string, number | null | 'unknown'> = {}
      for (const a of accountList) {
        const known = prev[a]
        next[a] = sameDate && typeof known === 'number' ? known : null
      }
      return next
    })

    let cancelled = false
    const handle = setTimeout(async () => {
      try {
        const qs = new URLSearchParams({ accounts: accountsKey, as_of: entryDate })
        const res = await fetch(`/api/bookkeeping/account-balances?${qs}`)
        if (cancelled) return
        if (!res.ok) {
          setAccountBalances(unknown())
          return
        }
        // balance null: no fiscal year holds the date.
        const body = (await res.json()) as {
          data: Array<{ account_number: string; balance: number | null }>
        }
        if (cancelled) return
        saldoReadFor.current = entryDate
        setAccountBalances((prev) => {
          const next = { ...prev }
          for (const row of body.data) next[row.account_number] = row.balance ?? 'unknown'
          return next
        })
      } catch {
        if (!cancelled) setAccountBalances(unknown())
      }
    }, 150)

    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [accountsKey, entryDate])

  // What the typed-but-unposted rows would do to each account's saldo. The
  // /account-balances convention is debit-positive for every class, so
  // delta = debit - credit encodes direction without needing the account type:
  // rendering "before -> after" gives instant feedback on whether the chosen
  // side increases or decreases the account.
  const draftDeltas = useMemo(() => {
    const deltas: Record<string, number> = {}
    for (const l of lines) {
      if (!ACCOUNT_NUMBER_RE.test(l.account_number)) continue
      const delta = (parseFloat(l.debit_amount) || 0) - (parseFloat(l.credit_amount) || 0)
      if (delta === 0) continue
      deltas[l.account_number] = roundOre((deltas[l.account_number] ?? 0) + delta)
    }
    return deltas
  }, [lines])

  // New rows inherit the current header default (a row without a per-row
  // override follows the header (see setHeaderDimension).
  const makeBlankLine = useCallback(
    (): FormLine =>
      Object.keys(headerDims).length > 0
        ? { ...BLANK_LINE, dimensions: { ...headerDims } }
        : { ...BLANK_LINE },
    [headerDims]
  )

  const addLine = () => {
    setLines([...lines, makeBlankLine()])
  }

  const removeLine = (index: number) => {
    if (lines.length <= 2) return
    setLines(lines.filter((_, i) => i !== index))
    // Keep the open dimension popover attached to the same row after the splice.
    setDimPopoverRow((r) => (r === null ? r : r === index ? null : r > index ? r - 1 : r))
  }

  /**
   * Header default write-through. Inheritance rule: a row inherits dimension
   * `dimNo` iff its current value equals the previous header default (unset
   * counts as equal to an unset default). Inheriting rows follow the change
   * (including clearing); rows whose value differs are per-row overrides and
   * are left untouched. A row explicitly set to the same code as the header is
   * indistinguishable from an inherited one and follows later header changes
   * by design: the per-row maps stay the single source of truth.
   */
  const setHeaderDimension = (dimNo: string, code: string | null) => {
    const prev = headerDims[dimNo]
    const next = code?.trim() || undefined
    setHeaderDims((h) => {
      const out = { ...h }
      if (next) out[dimNo] = next
      else delete out[dimNo]
      return out
    })
    setLines((ls) =>
      ls.map((l) => {
        if (l.dimensions?.[dimNo] !== prev) return l // per-row override: keep
        const dims = { ...(l.dimensions ?? {}) }
        if (next) dims[dimNo] = next
        else delete dims[dimNo]
        return { ...l, dimensions: Object.keys(dims).length > 0 ? dims : undefined }
      })
    )
  }

  const updateLineDimension = (index: number, dimNo: string, code: string | null) => {
    setLines((ls) =>
      ls.map((l, i) => {
        if (i !== index) return l
        const dims = { ...(l.dimensions ?? {}) }
        const trimmed = code?.trim()
        if (trimmed) dims[dimNo] = trimmed
        else delete dims[dimNo]
        return { ...l, dimensions: Object.keys(dims).length > 0 ? dims : undefined }
      })
    )
  }

  // Compact per-row display, e.g. "KS01 · P001" (dim number order).
  const compactDims = (dims: Record<string, string>) =>
    Object.entries(dims)
      .filter(([, v]) => v)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, v]) => v)
      .join(' · ')

  // Close the row dimension popover on outside click (same pattern as the
  // comboboxes' own dropdowns).
  useEffect(() => {
    if (dimPopoverRow === null) return
    function handlePointerDown(e: MouseEvent | TouchEvent) {
      const target = e.target as Element
      // The comboboxes' lists float on document.body (data-dialog-companion):
      // a press in one is a pick for this popover.
      if (target.closest?.('[data-dialog-companion]')) return
      if (dimPopoverRef.current && !dimPopoverRef.current.contains(target)) {
        setDimPopoverRow(null)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('touchstart', handlePointerDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('touchstart', handlePointerDown)
    }
  }, [dimPopoverRow])

  const updateLine = (
    index: number,
    field: keyof FormLine,
    value: string,
    // An account created a moment ago: not in `accounts` as this closure sees it.
    createdAccount?: { account_number: string; account_name?: string },
  ) => {
    // An amount needs nothing but the row itself, so it is written on the
    // latest rows: two amount writes in one tick (a minus figure moved to the
    // other side as the next field proposes its own) both land. A figure on
    // one side clears the other.
    if (field === 'debit_amount' || field === 'credit_amount') {
      const other = field === 'debit_amount' ? 'credit_amount' : 'debit_amount'
      setLines((current) =>
        current.map((line, i) =>
          i === index ? { ...line, [field]: value, ...(value ? { [other]: '' } : {}) } : line,
        ),
      )
      return
    }

    const newRule = field === 'account_number' && value !== lines[index]?.account_number
      ? vatCodeRuleForAccount(value, accountByNumber.get(value))
      : null
    // An account that cannot have the svensk moms split out of the row (4531,
    // an export sale, a sale that was a purchase): it goes back into the row.
    const updated = [
      ...(newRule ? domesticVatBeforeAccountChange(lines, index, value, domesticVatRowOf, makeBlankLine) : lines),
    ]
    updated[index] = { ...updated[index], [field]: value }

    // A new account decides the momskod again (crm#1096), except that a code
    // chosen on an ordinary cost account survives a correction to another one.
    if (newRule) {
      updated[index].vat_code = vatCodeAfterAccountChange(updated[index].vat_code, newRule)
      // "Ingen momskod" where the purchase carries one is a choice: it stays, but not on
      // an account with a box of its own, as in Bokför direkt (withExplicitAccountEdit).
      if (purchaseVatCode && lines[index]?.vat_code === null && newRule.mode !== 'fixed') updated[index].vat_code = null
    }

    // Auto-fill line description from account name when selecting an account.
    // NOTE: we intentionally do NOT auto-fill a balancing amount here: that was
    // surprising when splitting across several lines. The balancing amount is
    // now opt-in via double-clicking a debit/credit field (handleFillBalance).
    if (field === 'account_number' && value) {
      // Fall back to the BAS catalogue so the description still auto-fills when
      // the chosen account isn't in the active chart yet.
      const account =
        accounts.find((a) => a.account_number === value) ??
        catalog.find((a) => a.account_number === value) ??
        (createdAccount?.account_number === value ? createdAccount : undefined)
      if (account?.account_name) {
        updated[index].line_description = account.account_name
        // Fortnox-style: seed the verifikationstext from the first row's account
        // when the user hasn't typed one yet. Non-destructive: never overwrites.
        if (index === 0 && !description.trim()) {
          setDescription(account.account_name)
        }
      }
    }

    // A sale on an account with a rate of its own (3922 at 6 %) is split at
    // that rate, so its utgående moms is not left out; the menu changes it.
    // Not before the VAT registration is known: a company without one books none.
    setLines(newRule
      ? domesticVatAfterAccountChange(updated, index, companySettings ? domesticVatRowOf : null, makeBlankLine)
      : updated)
  }

  // A code the menu sets. Svensk moms the row was split into goes back into
  // its amount first: with omvänd moms, or none, the row is all that was paid.
  const updateLineVatCode = (index: number, code: VoucherLineVatCode | null | undefined) => {
    // Without a choice the purchase's own momskod would come back, so "Ingen momskod" is one there.
    const chosen = code ?? (purchaseVatCode ? null : code)
    setDimPopoverRow(null)
    setLines((ls) =>
      pickDomesticVat(ls, index, null, domesticVatRowOf, makeBlankLine)
        .map((l, i) => (i === index ? { ...l, vat_code: chosen } : l)),
    )
  }

  // Svensk moms: the row's amount is split into the net and a row on 2641.
  // Where the purchase carries omvänd moms, the split is a choice against it:
  // the seller charged Swedish moms, so the row takes no omvänd moms as well,
  // also when its 2641 row is there already (typed by hand, at the rate picked).
  const splitLineVat = (index: number, rate: VoucherLineVatRate) => {
    setDimPopoverRow(null)
    setLines((ls) => {
      const split = pickDomesticVat(ls, index, rate, domesticVatRowOf, makeBlankLine)
      return purchaseVatCode && domesticVatStates(ls, domesticVatRowOf).get(index)?.status === 'ready'
        ? split.map((l, i) => (i === index ? { ...l, vat_code: null } : l))
        : split
    })
  }

  // Outstanding imbalance from every line except `excludeIndex`.
  // Positive => debit side is short (a debit on the target row balances it);
  // negative => credit side is short.
  const computeBalancingDiff = useCallback(
    (excludeIndex: number) => {
      const others = lines.filter((_, i) => i !== excludeIndex)
      const d = others.reduce((sum, l) => sum + (parseFloat(l.debit_amount) || 0), 0)
      const c = others.reduce((sum, l) => sum + (parseFloat(l.credit_amount) || 0), 0)
      return roundOre(c - d)
    },
    [lines]
  )

  // Opt-in balancing: double-click a debit/credit field to fill the amount that
  // makes the voucher balance. No-op if already balanced or if the balancing
  // entry belongs on the other side.
  const handleFillBalance = (index: number, side: 'debit' | 'credit') => {
    const diff = computeBalancingDiff(index)
    const fill = side === 'debit' ? diff : -diff
    if (fill <= 0) return
    updateLine(index, side === 'debit' ? 'debit_amount' : 'credit_amount', formatAmountInput(fill, '.'))
  }

  // Tabbing (or clicking) into an untouched amount proposes the outstanding
  // difference, so the closing row of a moms-split voucher fills itself. The
  // proposal is pre-selected: typing replaces it, which keeps a multi-row split
  // exactly as fast as before. Guards: the row must already have an account (so
  // you can tab through the trailing blank row) and both amounts must still be
  // empty (never overwrite a typed figure). A difference that belongs in
  // kredit is proposed there while focus stays in debet, where it lands after
  // an account is chosen: the figure shows in its own column, a debit typed
  // instead clears it, and Tab or Enter moves onto it.
  const handleAmountFocus =
    (index: number, side: 'debit' | 'credit') =>
    (e: React.FocusEvent<HTMLInputElement>) => {
      const target = e.currentTarget
      const line = lines[index]
      if (!line || !line.account_number) return
      if (line.debit_amount || line.credit_amount) return
      const diff = computeBalancingDiff(index)
      const focused = side === 'debit' ? 'debit_amount' : 'credit_amount'
      const proposeIn = balancingProposalSide(focused, diff)
      if (!proposeIn) return
      updateLine(index, proposeIn, formatAmountInput(Math.abs(diff), '.'))
      // Select after the controlled re-render has written the value.
      if (proposeIn === focused) requestAnimationFrame(() => target.select())
    }

  // Move focus to a row's input. Deferred a frame so it runs after any
  // re-render (e.g. the auto-appended trailing row).
  const focusRowInput = useCallback(
    (refs: React.RefObject<(HTMLInputElement | null)[]>, index: number) => {
      requestAnimationFrame(() => {
        const target = refs.current?.[index]
        target?.focus()
        target?.select?.()
      })
    },
    []
  )
  const focusAccount = useCallback((index: number) => focusRowInput(accountRefs, index), [focusRowInput])
  const focusDebit = useCallback((index: number) => focusRowInput(debitRefs, index), [focusRowInput])
  const focusCredit = useCallback((index: number) => focusRowInput(creditRefs, index), [focusRowInput])

  // Keep exactly one trailing blank row so the user never has to click "Lägg
  // till rad": once the last row is started (account or amount), append a fresh
  // blank below it. Applies uniformly to typed, templated and copied lines.
  // The guard lives inside the functional updater so chained updates see each
  // other's result, making it idempotent and safe under StrictMode's dev-only
  // double-invoke (no runaway append, no double blank row).
  //
  // A blank last row needs nothing, so no update is made then. This effect
  // runs after every keystroke in a row, and right after a render React does
  // not drop an update that changes nothing: it leaves one more render
  // pending behind the keystroke. React counts each commit that leaves one
  // pending as nested: keystrokes handled before that render ran (fast typing
  // of a long radtext) added up, and past 50 the next keystroke threw
  // "Maximum update depth exceeded" (React #185) in its own setLines.
  useEffect(() => {
    const last = lines[lines.length - 1]
    if (!last || isBlankVoucherRow(last)) return
    setLines((prev) => {
      const latest = prev[prev.length - 1]
      return !latest || isBlankVoucherRow(latest) ? prev : [...prev, makeBlankLine()]
    })
  }, [lines, makeBlankLine])

  // Inline (bare) review: move focus to the confirm button when it opens so
  // Enter posts: parity with the ConfirmationDialog's autoFocusConfirm.
  useEffect(() => {
    if (bare && showReview) {
      requestAnimationFrame(() => bareConfirmRef.current?.focus())
    }
  }, [bare, showReview])

  // Only lines with both an account and a non-zero amount end up in the submit
  // payload (see the filter in handleConfirm). Compute totals and balance from
  // those same lines so the enable-gate matches what the API will actually see.
  const submittableLines = lines.filter((l) => {
    const d = parseFloat(l.debit_amount) || 0
    const c = parseFloat(l.credit_amount) || 0
    return !!l.account_number && (d > 0 || c > 0)
  })
  const incompleteLineCount = lines.filter((l) => {
    const d = parseFloat(l.debit_amount) || 0
    const c = parseFloat(l.credit_amount) || 0
    const hasAmount = d > 0 || c > 0
    const hasAccount = !!l.account_number
    // Row counts as incomplete if exactly one of (account, amount) is present.
    return hasAccount !== hasAmount
  }).length
  const { totalDebit, balanced } = lineBalance(submittableLines)
  const isBalanced = balanced && submittableLines.length >= 2 && incompleteLineCount === 0

  // Each line with the lines its momskod generates (crm#1096). Derived on every
  // render, never stored, so they follow the line's amount, account and code.
  // They net to zero, so balance and the FX base above stay on the typed lines;
  // bookedLines is the verifikat that is shown, saved as mall and posted.
  const lineGroups = useMemo(
    () => groupVoucherLinesWithVatCodes(withPurchaseVatCode(lines, purchaseVatCode, vatRowOf ?? undefined), vatRowOf),
    [lines, purchaseVatCode, vatRowOf],
  )
  // The svensk moms each row has or can take.
  const domesticVat = useMemo(() => domesticVatStates(lines, domesticVatRowOf), [lines, domesticVatRowOf])
  const bookedLines = useMemo<FormLine[]>(
    () => lineGroups.flatMap((group) => [group.line, ...group.generated]),
    [lineGroups],
  )
  const generatedTotals = lineGroups.reduce(
    (sum, group) => {
      for (const l of group.generated) {
        sum.debit += parseFloat(l.debit_amount) || 0
        sum.credit += parseFloat(l.credit_amount) || 0
      }
      return sum
    },
    { debit: 0, credit: 0 },
  )
  // Summa adds up every amount on the rows, so it agrees with what they show
  // (an amount on a row still without an account counts); whether the
  // verifikat can be booked stays on the submittable lines above.
  const shownBalance = lineBalance(lines)
  const shownTotalDebit = roundOre(shownBalance.totalDebit + generatedTotals.debit)
  const shownTotalCredit = roundOre(shownBalance.totalCredit + generatedTotals.credit)
  const vatCodeConflicts = vatCodeConflictAccounts(lineGroups)
  const hasVatCodeConflict = vatCodeConflicts.length > 0
  // Until the chart is known the purchase's omvänd moms is on no row: it would be posted without it.
  const purchaseVatPending = !!purchaseVatCode && !chartReady

  // A saved draft or a Kopiera copy of a verifikat this form posted carries
  // what a momskod generated as ordinary lines, directly under their line:
  // fold them back into that line's momskod once the chart is known, so they
  // follow the line again. Lines from bank and inbox proposals are placed
  // elsewhere and stay as typed. A draft being edited keeps its saved shape.
  const vatFoldPendingRef = useRef(initialLines !== undefined)
  useEffect(() => {
    if (!vatFoldPendingRef.current || !vatRowOf) return
    vatFoldPendingRef.current = false
    setLines((prev) => foldGeneratedVatLines(prev, vatRowOf, { stored: !!editEntryId }))
  }, [vatRowOf, editEntryId])

  // An account chosen before the form opened gets its own moms here, once:
  // never before the company's VAT registration is known. A form nobody has
  // touched yet still counts as untouched: the split is the form's own.
  const chosenAccountVatPendingRef = useRef(chosenAccountRow !== undefined)
  useEffect(() => {
    if (!chosenAccountVatPendingRef.current || chosenAccountRow === undefined || !vatRowOf || !companySettings) return
    chosenAccountVatPendingRef.current = false
    const next = domesticVatAfterAccountChange(lines, chosenAccountRow, domesticVatRowOf, makeBlankLine)
    if (next === lines) return
    setLines(next)
    if (contentKey === openedWith) setOpenedWith(formContentKey(description, notes, next))
  }, [vatRowOf, domesticVatRowOf, companySettings, chosenAccountRow, makeBlankLine, lines, contentKey, openedWith, description, notes])

  // Account number → name, so derived template lines get meaningful labels
  // and the Konto field names the account beside its number: the company's
  // chart, then BAS for a standard account not activated yet.
  const accountNameMap = useMemo(
    () => templateAccountNames(accounts, catalog),
    [accounts, catalog],
  )
  // Template lines derived from the current kontering. Fewer than two usable
  // lines (a 4-digit account + an amount) disables "Spara som mall".
  const derivedTemplateLines = useMemo(
    () => deriveTemplateLinesFromBooking(bookedLines, accountNameMap),
    [bookedLines, accountNameMap],
  )

  const rate = parseFloat(exchangeRate) || 0
  // If user has manually entered a foreign amount, use that; otherwise derive from SEK total
  const parsedForeignInput = parseFloat(foreignAmount) || 0
  const computedForeignAmount = isForeign && rate > 0
    ? (parsedForeignInput > 0
      ? parsedForeignInput
      : (totalDebit > 0 ? roundOre(totalDebit / rate) : 0))
    : 0
  // The expected SEK equivalent based on foreign amount × rate
  const computedSekAmount = isForeign && rate > 0 && computedForeignAmount > 0
    ? sekOfForeign(computedForeignAmount, rate)
    : 0

  // Month/period safety signals surfaced at the review step (not as a blocking
  // dialog on every date change (that would add friction to routine entry).
  const monthLabel = useCallback(
    (ym: string) => {
      const [y, m] = ym.split('-').map(Number)
      if (!y || !m) return ym
      return new Date(y, m - 1, 1).toLocaleDateString(locale === 'en' ? 'en-GB' : 'sv-SE', {
        month: 'long',
        year: 'numeric',
      })
    },
    [locale]
  )
  const selectedPeriodObj = periods.find((p) => p.id === selectedPeriod)
  const saldoHistoryBalance = saldoHistoryAccount ? accountBalances[saldoHistoryAccount] : undefined
  const selectedPeriodLocked = !!(selectedPeriodObj?.locked_at || selectedPeriodObj?.is_closed)
  const dateIsStated = !!initialDate && entryDate === initialDate
  const dateNotice = voucherDateNotice({
    entryDate,
    dateIsStated,
    datePeriod: periodMismatch ? null : selectedPeriodObj,
    workingPeriod,
    previousMonth,
  })
  const dateNoticeLine = dateNotice && (
    <AttnLine>
      {dateNotice.kind === 'other_year'
        ? t('date_other_year', { year: dateNotice.year, working: dateNotice.working })
        : t('review_month_changed', { prev: monthLabel(dateNotice.previous), current: monthLabel(dateNotice.current) })}
    </AttnLine>
  )

  const handleTemplateApply = (
    templateLines: FormLine[],
    templateDescription: string,
    category?: BookingTemplateCategory,
  ) => {
    setLines(templateLines)
    if (!description) setDescription(templateDescription)
    // Route templates whose category maps to a dedicated source type (VAT ->
    // vat_settlement) so the entry books into that type's configured series.
    // Create mode only: embedded/edit keep their caller-provided source type.
    // Non-mapped categories fall back to the form's base source type, which
    // also reverts a prior VAT routing if the user swaps templates.
    if (!embedded && !editEntryId) {
      const base = sourceType ?? 'manual'
      const routed = sourceTypeForTemplateCategory(category) ?? base
      if (routed !== effectiveSourceType) {
        setEffectiveSourceType(routed)
        effectiveSourceTypeRef.current = routed
        applySeriesForSourceType(routed)
      }
    }
  }

  // Wipe the form back to a blank entry. Mirrors the post-submit reset: it
  // clears the data the user typed (lines, description, note, attachments,
  // currency) but keeps the contextual defaults (period, date) so the form is
  // immediately ready for the next entry. Template-routed source type does NOT
  // survive a clear: the next entry is hand-typed, and a sticky vat_settlement
  // would tag it into the moms series and skip the manual-entry underlag
  // tracking. Posted entries are immutable, so that mistag is storno-only.
  const handleClearAll = () => {
    setOpenedWith(BLANK_FORM_CONTENT)
    setDescription('')
    setNotes('')
    setUploadedFiles([])
    setPickedInboxDocs([])
    setLines([{ ...BLANK_LINE }, { ...BLANK_LINE }])
    setHeaderDims({})
    setEntryCurrency('SEK')
    setExchangeRate('')
    setForeignAmount('')
    setNoDocRequired(false)
    setNoDocReason('')
    if (!embedded && !editEntryId) {
      const base = sourceType ?? 'manual'
      setEffectiveSourceType(base)
      effectiveSourceTypeRef.current = base
      // Back to the series the form opened on, the pick and the letter shown
      // together: a letter left showing would post in a series the next
      // verifikat does not keep. Its underlag moves the default again.
      setPickedSeries(null)
      if (initialVoucherSeries) setVoucherSeries(initialVoucherSeries)
      else applySeriesForSourceType(base)
    }
  }

  const handleOpenCreateAccount = (lineIndex: number, prefill: string) => {
    setCreatingAccountForLine(lineIndex)
    setCreateAccountPrefill(prefill)
  }

  // After a new account is created, refresh the chart, auto-select it on the
  // line that initiated the create, and close the dialog. All other form
  // state is preserved: we never navigate away from the form.
  //
  // Only the number is required: the dialog also reaches here after
  // reactivating an existing account, where the rest of the row is whatever
  // the company already had stored and is picked up by fetchAccounts.
  //
  // The create path also reports the new account's name. The refreshed chart
  // is not visible in this closure, so the name is handed to updateLine: a
  // new own account fills the line description like a BAS account does
  // (crm#1821).
  const handleAccountCreated = async (account: { account_number: string; account_name?: string }) => {
    await invalidateReferenceData('ref:accounts')
    if (creatingAccountForLine != null) {
      updateLine(creatingAccountForLine, 'account_number', account.account_number, account)
    }
    setCreatingAccountForLine(null)
    setCreateAccountPrefill('')
  }

  const handleReview = () => {
    if (!selectedPeriod || !description || !isBalanced || periodMismatch || hasVatCodeConflict || purchaseVatPending) {
      setShowValidationHints(true)
      return
    }
    setShowValidationHints(false)
    if (!embedded && !bare && attachedUnderlagCount === 0) {
      setShowNoDocWarning(true)
      return
    }
    setShowReview(true)
  }

  // Nothing in flight and the user may write: the buttons' enable gate.
  // Validity is deliberately NOT part of it; an attempt on an incomplete
  // form is what surfaces the validation hints.
  const processReady = () =>
    !isUploading &&
    canWrite &&
    !isSubmitting &&
    !isSavingDraft

  // Carry out what resolveVoucherEnter decided for an Enter keypress. The
  // decision (which field, which row, review or not) lives in
  // lib/bookkeeping/voucher-enter-key.ts; this only touches focus and state.
  const applyEnterAction = (action: VoucherEnterAction) => {
    if (action.kind === 'review') {
      if (processReady()) handleReview()
      return
    }
    if (action.kind !== 'focus') return
    if (action.appendRow) addLine()
    if (action.field === 'account') focusAccount(action.row)
    else if (action.field === 'debit') focusDebit(action.row)
    else focusCredit(action.row)
  }

  // Which konteringsrad's account input an element is, or -1. The account
  // combobox takes no onKeyDown, so the form-level handler recognises it by
  // its ref.
  const accountRowOf = (el: EventTarget) => accountRefs.current.indexOf(el as HTMLInputElement)

  // Form-level Enter. Inside the konteringsrader Enter moves forward and only
  // an empty row's empty account field opens the review; any other control
  // (date, series, currency) opens the review exactly as the Granska & skapa
  // button does. Whether the voucher balances plays no part: it balances
  // several times while a payroll voucher is keyed (crm#229). Exceptions that
  // stay intact: the account combobox consumes Enter when it selects a
  // suggestion or re-commits a full number (we skip when defaultPrevented),
  // the per-field handlers below consume their own Enter, the internal-note
  // textarea keeps newlines, and the inline review owns its own Enter.
  //
  // ⌘⏎ / Ctrl+⏎ from any field runs the primary button's own handler (lib/
  // bookkeeping/voucher-enter-key.ts resolveVoucherSubmitChord): Granska &
  // skapa with its validation and its confirm step, or Spara ändringar on a
  // draft. Never from the review or one of the form's dialogs (portalled,
  // so outside this element's DOM even though the key bubbles here), which
  // answer to their own buttons.
  const handleFormKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const submit = resolveVoucherSubmitChord(e, {
      handled: e.defaultPrevented,
      reviewOpen: showReview,
      fromOverlay: !e.currentTarget.contains(e.target as Node),
      editing: !!editEntryId,
    })
    if (submit) {
      if (submit.kind === 'none') return
      e.preventDefault()
      if (!processReady()) return
      if (submit.kind === 'save_edit') void handleSaveEdit()
      else handleReview()
      return
    }
    if (e.key !== 'Enter') return
    if (e.defaultPrevented || showReview) return
    const target = e.target as HTMLElement
    if (target.tagName === 'TEXTAREA') return
    e.preventDefault()
    const row = accountRowOf(target)
    applyEnterAction(
      resolveVoucherEnter(
        row !== -1
          ? { kind: 'account', row, text: (target as HTMLInputElement).value }
          : { kind: 'other' },
        lines
      )
    )
  }

  // Enter in a debet/kredit field: debet → kredit → nästa rads konto, landing
  // on an empty row past the last one. Never opens the review.
  const handleAmountKeyDown =
    (index: number, side: 'debit' | 'credit') =>
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      // ⌘⏎ goes on to the form's handler.
      if (e.key !== 'Enter' || isVoucherSubmitChord(e)) return
      e.preventDefault()
      applyEnterAction(resolveVoucherEnter({ kind: side, row: index }, lines))
    }

  // Enter in a radbeskrivning continues to that row's amount.
  const handleLineDescKeyDown =
    (index: number) => (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== 'Enter' || isVoucherSubmitChord(e)) return
      e.preventDefault()
      applyEnterAction(resolveVoucherEnter({ kind: 'line_description', row: index }, lines))
    }

  // Enter in the verifikationstext drops into the first row still missing an
  // account, so the top-to-bottom keyboard flow never needs the mouse.
  const handleHeaderDescKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isVoucherSubmitChord(e)) return
    e.preventDefault()
    applyEnterAction(resolveVoucherEnter({ kind: 'header_description' }, lines))
  }

  // Inner submit: builds payload, POSTs, throws a structured error on failure
  // (so the activation hook can intercept ACCOUNTS_NOT_IN_CHART).
  const postJournalEntry = useCallback(async () => {
    // bookedLines: the typed lines plus what their momskoder generate.
    const submittableLines = bookedLines.filter(
      (l) => l.account_number && (l.debit_amount || l.credit_amount)
    )

    // PRE-PASS: decide which single line carries the entry's FX metadata BEFORE
    // any line is built, so the answer cannot depend on line order. Deciding
    // inside the map meant the "already applied" latch only closed once the
    // loop had reached a hydrated FX line, so an agent-created EUR draft edited
    // here could end up with TWO lines claiming the same foreign amount; and
    // the old test (first account starting with '19') picked the SEK leg of a
    // EUR/SEK växling and dropped the metadata entirely on entries with no 19xx
    // line at all. lib/bookkeeping/fx-line-slot.ts states the rule.
    const fxSlot = resolveFxLineSlot(
      submittableLines.map((l) => ({
        account_number: l.account_number,
        debit_amount: parseFloat(l.debit_amount) || 0,
        credit_amount: parseFloat(l.credit_amount) || 0,
        currency: l.currency,
      })),
      { entryCurrency, exchangeRate: rate, foreignAmount: computedForeignAmount }
    )

    if (fxSlot.kind === 'unplaceable') {
      // `journal_entries` has no currency or exchange_rate column: a rate that
      // is not written onto a line is unrecoverable, and the verifikat would
      // post looking as if it had always been in SEK. Refuse instead, before
      // anything is sent, and say which rader are involved.
      const messageKey =
        fxSlot.reason === 'ambiguous'
          ? 'fx_unplaceable_ambiguous'
          : fxSlot.reason === 'currency_conflict'
            ? 'fx_unplaceable_currency_conflict'
            : 'fx_unplaceable_no_carrier'
      const message = t(messageKey, {
        currency: entryCurrency,
        amount: computedForeignAmount.toLocaleString('sv-SE', { minimumFractionDigits: 2 }),
        rate: rate.toLocaleString('sv-SE', { minimumFractionDigits: 4 }),
        accounts: fxSlot.accounts.join(', '),
        lineCurrency: fxSlot.lineCurrency ?? '',
      })
      throw Object.assign(new Error(message), { body: { error: { message } }, status: 400 })
    }

    const entryLines: CreateJournalEntryLineInput[] = submittableLines.map((l, index) => {
      const base: CreateJournalEntryLineInput = {
        account_number: l.account_number,
        debit_amount: parseFloat(l.debit_amount) || 0,
        credit_amount: parseFloat(l.credit_amount) || 0,
        line_description: l.line_description || undefined,
      }

      if (l.dimensions) {
        const dims = Object.fromEntries(
          Object.entries(l.dimensions).filter(([, v]) => typeof v === 'string' && v.trim() !== '')
        )
        if (Object.keys(dims).length > 0) base.dimensions = dims
      }

      if (l.tax_code) base.tax_code = l.tax_code

      if (l.currency) {
        // The line speaks for itself (hydrated draft, agent-created entry).
        base.currency = l.currency
        if (l.amount_in_currency != null) base.amount_in_currency = l.amount_in_currency
        if (l.exchange_rate != null) base.exchange_rate = l.exchange_rate
      } else if (fxSlot.kind === 'slot' && fxSlot.index === index) {
        base.currency = entryCurrency
        base.amount_in_currency = computedForeignAmount
        base.exchange_rate = rate
      }

      return base
    })

    const baseUrl = submitUrl ?? '/api/bookkeeping/journal-entries'
    // Edit mode PATCHes the draft in place; create mode POSTs (with ?as_draft
    // when saving a draft rather than posting).
    const url = editEntryId
      ? `${baseUrl}/${editEntryId}`
      : saveAsDraftRef.current
        ? `${baseUrl}?as_draft=true`
        : baseUrl
    const res = await fetch(url, {
      method: editEntryId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fiscal_period_id: selectedPeriod,
        entry_date: entryDate,
        description,
        source_type: effectiveSourceType,
        source_id: sourceId,
        // Omitted while an embedded picker is still unresolved: see
        // seriesResolved. Endpoints that do not declare the key strip it.
        ...(seriesResolved ? { voucher_series: voucherSeries || 'A' } : {}),
        notes: notes || undefined,
        lines: entryLines,
        // Set only when retrying past the booking-time duplicate guard (see
        // handleBookAnyway). Stripped by schemas that don't declare it, so a
        // stray value never reaches the manual journal-entry endpoint.
        ...(forceDuplicateRef.current ?? {}),
        // Set only when resending past the booking-time voucher warnings
        // (handleConfirmWarnings). Same strip-safety as the force fields.
        ...(acknowledgedWarningsRef.current ?? {}),
        // "Inget underlag krävs" from the no-underlag step: the route marks the
        // verifikat it posts. Never with a draft.
        ...(sendNoDocRequired && !saveAsDraftRef.current
          ? { no_document_required: { reason: noDocReason.trim() || null } }
          : {}),
        // Fields only the caller's endpoint knows about. Same safety as above:
        // a schema that does not declare a key strips it, so this cannot leak
        // into the manual journal-entry route.
        ...(extraBody ?? {}),
      }),
    })
    // Each door answers its own shape (lib/bookkeeping/booking-answer.ts).
    return bookedEntryOf(await throwOnStructuredError(res))
  }, [bookedLines, rate, entryCurrency, computedForeignAmount, t, submitUrl, editEntryId, selectedPeriod, entryDate, description, effectiveSourceType, sourceId, voucherSeries, seriesResolved, notes, sendNoDocRequired, noDocReason, extraBody])

  const { runSubmit, dialog: activationDialog, confirm: confirmActivation, cancel: cancelActivation } =
    useSubmitWithAccountActivation(postJournalEntry)

  // Attach the uploaded underlag to the entry that was just written. BFL 5 kap
  // 7 § requires the verifikation to reference its underlag and BFL 7 kap
  // requires that underlag to be archived with it, but the entry is already
  // committed when this runs: a failed link cannot be rolled back, only
  // reported. Files that did not attach are kept in the upload zone while the
  // form is there; a host that closes or shows a new form drops them, so the
  // toast names the files and links the verifikat they belong to.
  const linkUploadedDocuments = async (
    journalEntryId: string | undefined,
  ): Promise<DocumentLinkFailure[]> => {
    // Uploads, then inbox picks: a pick's inbox item goes with its document,
    // so the link takes it out of the active inbox.
    const targets = underlagLinkTargets({ files: uploadedFiles, inboxDocs: pickedInboxDocs })
    if (targets.length === 0) {
      setUploadedFiles([])
      setPickedInboxDocs([])
      return []
    }
    if (!journalEntryId) {
      // No id came back, so there is nothing to link to: report it as a
      // failure rather than clearing the files behind a success toast.
      return targets.map((target) => ({
        documentId: target.documentId,
        fileName: target.fileName ?? null,
        status: 0,
        code: null,
        reason: null,
      }))
    }
    const { failed } = await linkDocuments(targets, journalEntryId)
    if (failed.length === 0) {
      setUploadedFiles([])
      setPickedInboxDocs([])
      return []
    }
    const failedIds = new Set(failed.map((f) => f.documentId))
    setUploadedFiles((prev) => prev.filter((f) => f.id != null && failedIds.has(f.id)))
    setPickedInboxDocs((prev) => prev.filter((d) => failedIds.has(d.document_id)))
    return failed
  }

  const handleConfirm = async () => {
    setIsSubmitting(true)
    saveAsDraftRef.current = false
    try {
      const booked = await runSubmit()
      // Before the underlag is linked: that takes a while, and the form can be closed meanwhile.
      if (!dateIsStated) rememberPostedMonth(company?.id, entryDate)

      const journalEntryId = booked.id ?? undefined
      const voucher = formatVoucher(booked)
      const linkFailures = await linkUploadedDocuments(journalEntryId)

      if (linkFailures.length > 0) {
        // The verifikat exists but its underlag does not: say exactly that.
        // Never the plain "Verifikation skapad", which would leave the user
        // believing the receipt is on the books.
        toast({
          title: t('toast_created_missing_docs_title'),
          description: t('toast_created_missing_docs_description', {
            voucher,
            count: linkFailures.length,
            files: formatFailedDocumentNames(linkFailures),
          }),
          variant: 'destructive',
          action: journalEntryId ? (
            <ToastAction altText={t('toast_open_entry')} asChild>
              <Link href={`/bookkeeping/${journalEntryId}`}>{t('toast_open_entry')}</Link>
            </ToastAction>
          ) : undefined,
        })
      } else if (booked.no_document_required === false) {
        // Posted, but "Inget underlag krävs" did not stick: the verifikat
        // shows as missing underlag until it is marked in the list.
        toast({
          title: t('toast_created_no_doc_mark_failed_title'),
          description: t('toast_created_no_doc_mark_failed_description', { voucher }),
          variant: 'destructive',
        })
      } else {
        toast({
          title: t('toast_created_title'),
          description: t('toast_created_description', { voucher }),
        })
      }
      setPreviousMonth(lastPostedMonth(company?.id))
      setShowReview(false)
      setOpenedWith(BLANK_FORM_CONTENT)
      // A new entry: its underlag moves the series default again.
      setPickedSeries(null)
      setDescription('')
      setNotes('')
      setLines([{ ...BLANK_LINE }, { ...BLANK_LINE }])
      setHeaderDims({})
      setEntryCurrency('SEK')
      setExchangeRate('')
      setForeignAmount('')
      setNoDocRequired(false)
      setNoDocReason('')
      onCreated?.({ entryDate, voucher: booked.voucher_number ? voucher : null, chosenSeries })
      if (journalEntryId) {
        onEntryCreated?.(journalEntryId, booked)
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'cancelled') {
        // User dismissed the activation dialog: no toast needed
      } else {
        const anyErr = err as {
          body?: { error?: { code?: string; details?: { candidate?: BookedDuplicateCandidate; warnings?: VoucherWarning[] } } }
          status?: number
        }
        const candidate = anyErr.body?.error?.details?.candidate
        const warnings = anyErr.body?.error?.details?.warnings
        if (anyErr.body?.error?.code === 'VOUCHER_NEEDS_CONFIRMATION' && Array.isArray(warnings)) {
          // Keep the duplicate override of this attempt for the resend.
          warningsForceRef.current = forceDuplicateRef.current
          setVoucherWarnings(warnings)
        } else if (anyErr.body?.error?.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' && candidate) {
          // Soft duplicate guard fired: don't dead-end on a toast that merely
          // says "book anyway". Open the dialog so the user can review the
          // existing verifikat or confirm. handleBookAnyway re-submits with
          // force bound to this candidate.
          setDuplicateCandidate(candidate)
        } else {
          toast({
            title: t('toast_create_failed'),
            description: getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status }),
            variant: 'destructive',
          })
        }
      }
    } finally {
      setIsSubmitting(false)
    }
  }

  // Retry the booking past the duplicate guard. force is bound to the reviewed
  // candidate via the ref; cleared afterwards so a later normal submit can't
  // inherit it. handleConfirm runs its full success path (toast, reset,
  // onEntryCreated) exactly as a first-try booking would.
  const handleBookAnyway = async () => {
    const candidate = duplicateCandidate
    if (!candidate) return
    forceDuplicateRef.current = {
      force: true,
      // Bind on the voucher id: present on both a sibling-transaction candidate
      // and a ledger-only voucher candidate (which has no transaction_id).
      expected_duplicate_journal_entry_id: candidate.journal_entry_id,
    }
    setDuplicateCandidate(null)
    try {
      await handleConfirm()
    } finally {
      forceDuplicateRef.current = null
    }
  }

  // Resend past the booking-time voucher warnings the person just read: the
  // server checks again and refuses anything new, so this confirms exactly
  // what the dialog showed.
  const handleConfirmWarnings = async () => {
    const warnings = voucherWarnings
    if (!warnings) return
    acknowledgedWarningsRef.current = { acknowledged_warnings: warnings.map((w) => w.code) }
    forceDuplicateRef.current = warningsForceRef.current
    setVoucherWarnings(null)
    try {
      await handleConfirm()
    } finally {
      acknowledgedWarningsRef.current = null
      forceDuplicateRef.current = null
      warningsForceRef.current = null
    }
  }

  const handleSaveDraft = async () => {
    if (!selectedPeriod || !description || !isBalanced || periodMismatch || hasVatCodeConflict || purchaseVatPending) {
      setShowValidationHints(true)
      return
    }
    setShowValidationHints(false)
    setIsSavingDraft(true)
    saveAsDraftRef.current = true
    try {
      const booked = await runSubmit()

      const journalEntryId = booked.id ?? undefined
      const linkFailures = await linkUploadedDocuments(journalEntryId)

      if (linkFailures.length > 0) {
        // Same rule as the posted path: the draft was saved, the underlag was
        // not attached, and the user is told which files are missing.
        toast({
          title: t('toast_draft_missing_docs_title'),
          description: t('toast_draft_missing_docs_description', {
            count: linkFailures.length,
            files: formatFailedDocumentNames(linkFailures),
          }),
          variant: 'destructive',
          action: journalEntryId ? (
            <ToastAction altText={t('toast_open_entry')} asChild>
              <Link href={`/bookkeeping/${journalEntryId}`}>{t('toast_open_entry')}</Link>
            </ToastAction>
          ) : undefined,
        })
      } else {
        toast({
          title: t('toast_draft_saved_title'),
          description: t('toast_draft_saved_description'),
        })
      }
      setOpenedWith(BLANK_FORM_CONTENT)
      // A new entry: its underlag moves the series default again.
      setPickedSeries(null)
      setDescription('')
      setNotes('')
      setLines([{ ...BLANK_LINE }, { ...BLANK_LINE }])
      setHeaderDims({})
      setEntryCurrency('SEK')
      setExchangeRate('')
      setForeignAmount('')
      setNoDocRequired(false)
      setNoDocReason('')
      onCreated?.({ entryDate, voucher: null, chosenSeries })
      if (journalEntryId) {
        onEntryCreated?.(journalEntryId, booked)
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'cancelled') {
        // Activation dialog dismissed: silent
      } else {
        const anyErr = err as { body?: unknown; status?: number }
        toast({
          title: t('toast_save_draft_failed'),
          description: getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status }),
          variant: 'destructive',
        })
      }
    } finally {
      saveAsDraftRef.current = false
      setIsSavingDraft(false)
    }
  }

  // Edit an existing draft: PATCH in place (postJournalEntry routes to the
  // editEntryId URL) and keep it a draft. No field reset: the host dialog
  // closes on success via onUpdated.
  const handleSaveEdit = async () => {
    if (!selectedPeriod || !description || !isBalanced || periodMismatch || hasVatCodeConflict) {
      setShowValidationHints(true)
      return
    }
    setShowValidationHints(false)
    setIsSavingDraft(true)
    try {
      await runSubmit()
      toast({
        title: t('toast_updated_title'),
        description: t('toast_updated_description'),
      })
      onUpdated?.()
    } catch (err) {
      if (err instanceof Error && err.message === 'cancelled') {
        // Activation dialog dismissed: silent
      } else {
        const anyErr = err as { body?: unknown; status?: number }
        toast({
          title: t('toast_update_failed'),
          description: getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status }),
          variant: 'destructive',
        })
      }
    } finally {
      setIsSavingDraft(false)
    }
  }

  // What the primary will make, on the action row's left (Stil v3 footer
  // anatomy); said only once the next number is known, never guessed.
  const createsLine =
    nextVoucherNumber != null ? (
      <DialogConsequence>
        {t('consequence_creates_voucher', {
          voucher: formatVoucher({ voucher_series: voucherSeries, voucher_number: nextVoucherNumber }),
        })}
      </DialogConsequence>
    ) : null

  // The no-underlag step's "Inget underlag krävs": on, the posting marks the
  // verifikat, so it never shows as "Underlag saknas".
  const noDocChoice = offerNoDocChoice ? (
    <NoDocRequiredChoice
      checked={noDocRequired}
      onCheckedChange={setNoDocRequired}
      reason={noDocReason}
      onReasonChange={setNoDocReason}
      disabled={isSubmitting}
    />
  ) : null

  // Inline review for the modal (bare): swap the form body to a read-only
  // summary instead of stacking a second dialog over the form dialog. The
  // no-underlag caveat folds in here so there's a single confirm step.
  const reviewPanel = (
    <div
      className="space-y-4"
      // The host dialog swallows Escape (accidental-close guard), so Escape
      // here is free to mean "back to the form": keyboard mirror of ←.
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isSubmitting) {
          e.stopPropagation()
          setShowReview(false)
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowReview(false)}
          className="text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          ← {t('review_back')}
        </button>
        <span className="text-[15px] font-medium text-strong">
          {nextVoucherNumber != null
            ? t('review_title_with_voucher', { voucher: formatVoucher({ voucher_series: voucherSeries, voucher_number: nextVoucherNumber }) })
            : t('review_title')}
        </span>
      </div>

      {/* Attention as ochre sentences (convention 6), not boxed banners. */}
      {dateNoticeLine}
      {selectedPeriodLocked && <AttnLine>{t('review_period_locked')}</AttnLine>}
      {attachedUnderlagCount === 0 && (
        <AttnLine>{t('no_doc_attn')}</AttnLine>
      )}

      <JournalEntryReviewContent
        periodName={periods.find((p) => p.id === selectedPeriod)?.name || ''}
        entryDate={entryDate}
        description={description}
        notes={notes || undefined}
        voucherSeries={voucherSeries}
        lines={bookedLines}
        attachmentCount={attachedUnderlagCount}
        showBalanceBadge
        hideDate={false}
      />

      {noDocChoice}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t-hairline pt-3">
        {createsLine}
        <Button variant="ghost" onClick={() => setShowReview(false)} disabled={isSubmitting}>
          {t('review_back')}
        </Button>
        <Button ref={bareConfirmRef} onClick={handleConfirm} loading={isSubmitting}>
          {/* No underlag attached → explicit acknowledgement, equivalent to the
              blocking "Bokför utan underlag" dialog in the non-bare flow (BFL
              5 kap 6-7 §§). With a document it's the normal create label. */}
          {attachedUnderlagCount > 0
            ? t('review_confirm')
            : t('no_doc_confirm')}
        </Button>
      </div>
    </div>
  )

  const formContent = (
    <div className="space-y-4" onKeyDown={handleFormKeyDown}>
      {bare && showReview ? reviewPanel : (
      <>
      {/* Verifikat metadata: compact bar on top (Fortnox-style). Date, series
          and period are pre-filled; the period derives from the date. The
          konteringsrader below are the focus. */}
      <div className={onPage ? 'space-y-3 border-b-hairline pb-4' : 'rounded-lg p-3 space-y-3 bg-control shadow-raised'}>
        {/* The description takes the width; the date and the series are as
            wide as what they hold. A bank row's date is the row's and is not
            shown, and the series then sits beside the description. */}
        <div className={cn('grid gap-3 grid-cols-1', headerColumns(showHeaderDate, showSeries))}>
          {showHeaderDate && (
            // The date's figure: the underlag beside the form marks where its date stands.
            <div data-booking-figure="date" onInput={holdDate}>
              <Label className="text-xs text-muted-foreground">{t('date')}</Label>
              <Input
                type="date"
                value={entryDate}
                onChange={(e) => chooseDate(e.target.value)}
                autoFocus={previousVoucher !== null}
                className="mt-1 h-8"
              />
            </div>
          )}
          <div>
            <Label className="text-xs text-muted-foreground">{t('description')}</Label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onKeyDown={handleHeaderDescKeyDown}
              placeholder={t('description_placeholder')}
              className="mt-1 h-8"
            />
          </div>
          {showSeries && (
            // A list of single letters A-Z, not free text: a typo in a text
            // field would silently start a series no picker offers, with its
            // own number sequence. The named presets come first.
            <div className="w-full">
              <Label className="text-xs text-muted-foreground">{t('series')}</Label>
              <Select
                value={voucherSeries}
                onValueChange={(v) => {
                  setVoucherSeries(v)
                  setSeriesResolved(true)
                  setPickedSeries(v)
                }}
              >
                <SelectTrigger className="mt-1 h-8">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {seriesOptions.map((option) => (
                    <SelectItem key={option.letter} value={option.letter}>
                      <span className="font-mono">{option.letter}</span>
                      {option.label && (
                        <span className="ml-2 text-muted-foreground">{option.label}</span>
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          {/* The period is a total function of the entry date (Swedish fiscal
              periods never overlap), so it renders as derived text in both
              variants. The embedded Select this replaces allowed hand-picking
              a period that disagreed with the date, which only the DB period
              trigger would catch. */}
          {selectedPeriodObj && (
            <span className="text-muted-foreground">
              {t('fiscal_year')}:{' '}
              <span className="text-foreground">{fiscalYearShortName(selectedPeriodObj.name)}</span>
              {/* Creating, the footer states the number (Skapar verifikat). */}
              {nextVoucherNumber != null && editEntryId && (
                <span className="ml-2 font-mono text-foreground">
                  {voucherSeries}{nextVoucherNumber}
                </span>
              )}
            </span>
          )}
          {dateSameAs && (
            // Why the date is not today's, and the number just booked.
            <span className="text-muted-foreground" data-ph-mask="">
              {t('date_same_as', { voucher: dateSameAs })}
            </span>
          )}
          <div className="flex items-center gap-2">
            <Label className="text-xs text-muted-foreground">{t('currency')}</Label>
            <Select value={entryCurrency} onValueChange={(v) => {
              setEntryCurrency(v as Currency)
              if (v === 'SEK') {
                setExchangeRate('')
                setForeignAmount('')
              }
            }}>
              <SelectTrigger className="h-7 w-20 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CURRENCY_OPTIONS.map((c) => (
                  <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {/* A real control, not muted text: users missed the quiet
              "+ Intern anteckning" link (accounted#183). */}
          {!embedded && !showNotes && !notes && (
            <Button type="button" variant="outline" onClick={() => setShowNotes(true)}>
              <ChatBubbleLeftIcon className="h-4 w-4" />
              {t('add_internal_note')}
            </Button>
          )}
          {dimensionsEnabled && !showDims && (
            <button
              type="button"
              onClick={() => setShowDims(true)}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              + {t('add_dimensions')}
            </button>
          )}
        </div>

        {isForeign && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-40">
              <Label className="text-xs text-muted-foreground">
                {t('exchange_rate_label', { currency: entryCurrency })}
              </Label>
              <div className="relative mt-1">
                <Input
                  type="number"
                  value={exchangeRate}
                  onChange={(e) => setExchangeRate(e.target.value)}
                  placeholder="0,0000"
                  className="h-8 pr-8"
                  step="0.0001"
                  min="0"
                />
                {isFetchingRate && (
                  <SpinnerIcon className="absolute right-2 top-1.5 h-4 w-4 animate-spin text-muted-foreground" />
                )}
              </div>
            </div>
            <div className="w-40">
              <Label className="text-xs text-muted-foreground">
                {t('amount_in_currency_label', { currency: entryCurrency })}
              </Label>
              <Input
                type="number"
                value={foreignAmount || (computedForeignAmount > 0 && !parsedForeignInput ? formatAmountInput(computedForeignAmount, '.') : '')}
                onChange={(e) => setForeignAmount(e.target.value)}
                placeholder="0,00"
                className="mt-1 h-8"
                step="0.01"
                min="0"
              />
            </div>
            {rate > 0 && computedForeignAmount > 0 && (
              <p className="text-xs text-muted-foreground pb-1">
                {computedForeignAmount.toLocaleString('sv-SE', { minimumFractionDigits: 2 })} {entryCurrency} × {rate.toLocaleString('sv-SE', { minimumFractionDigits: 4 })} = {computedSekAmount.toLocaleString('sv-SE', { minimumFractionDigits: 2 })} SEK
              </p>
            )}
          </div>
        )}

        {!embedded && (showNotes || notes) && (
          <div>
            <Label className="text-xs text-muted-foreground">
              {t('internal_note')}{' '}
              <span className="font-normal">{t('internal_note_optional')}</span>
            </Label>
            <Textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('internal_note_placeholder')}
              className="mt-1 resize-none"
              rows={2}
              maxLength={2000}
              autoFocus={showNotes}
            />
          </div>
        )}

        {/* Header default dims: writes through to all rows without a per-row
            override (see setHeaderDimension for the inheritance rule). */}
        {dimensionsEnabled && showDims && (
          <div className="max-w-md space-y-1">
            <LineDimensionFields
              dimensions={headerDims}
              onChange={setHeaderDimension}
              inputClassName="h-8"
            />
          </div>
        )}

        {/* The month is said in the review step only: the date may not be typed yet. */}
        {dateNotice?.kind === 'other_year' && dateNoticeLine}

        {periodMismatch === 'no_period' && (
          <div className="flex items-start gap-3 rounded-lg p-3 bg-control shadow-raised">
            <ExclamationTriangleIcon className="h-5 w-5 text-attn mt-0.5 shrink-0" />
            <div className="flex-1 text-sm text-attn">
              <p className="font-medium">{t('no_period_warning', { date: entryDate })}</p>
              <p className="mt-0.5">
                {preFyClampTarget ? t('pre_fy_help') : t('no_period_help')}
              </p>
            </div>
            {/* Pre-FY: the date predates the first rakenskapsar. Offering
                "Skapa räkenskapsår" here would propose a pre-registration year
                (legally wrong); the correct remedy is booking on the first
                fiscal year's first day, so offer that instead. Setting the
                entry date state drives the /book payload even in embedded mode
                where the date input is hidden. */}
            {preFyClampTarget ? (
              <Button
                variant="outline"
                onClick={() => chooseDate(preFyClampTarget.period_start)}
                className="shrink-0"
              >
                <CalendarIcon className="h-3.5 w-3.5" />
                {t('pre_fy_book_on_first_day', { date: preFyClampTarget.period_start })}
              </Button>
            ) : (
              <Button
                variant="outline"
                onClick={() => setShowCreatePeriod(true)}
                className="shrink-0"
              >
                <CalendarIcon className="h-3.5 w-3.5" />
                {t('create_period')}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Konteringsrader: one editor on every width. */}
      <KonteringLinesEditor
        lines={lines}
        accounts={accounts}
        catalog={catalog}
        notActivatedLabel={t('account_not_activated')}
        accountName={(num) => accountNameMap[num]}
        accountNameInline
        onAccountChange={(index, num) => updateLine(index, 'account_number', num)}
        onAccountCommit={focusDebit}
        accountInputRef={(index, el) => { accountRefs.current[index] = el }}
        onCreateAccount={handleOpenCreateAccount}
        onAdd={addLine}
        onRemove={removeLine}
        onAmountChange={(index, field, value) => updateLine(index, field, value)}
        amountInputRef={(index, field, el) => {
          const refs = field === 'debit_amount' ? debitRefs : creditRefs
          refs.current[index] = el
        }}
        amountInputProps={(index, field) => {
          const side = field === 'debit_amount' ? 'debit' : 'credit'
          return {
            onKeyDown: handleAmountKeyDown(index, side),
            onFocus: handleAmountFocus(index, side),
            onDoubleClick: () => handleFillBalance(index, side),
            title: t('fill_balance_tooltip'),
          }
        }}
        onDescriptionChange={(index, value) => updateLine(index, 'line_description', value)}
        onDescriptionKeyDown={handleLineDescKeyDown}
        renderDescriptionExtra={(index) => {
          const line = lines[index]
          const vatGroup = lineGroups[index]
          return (
            <>
              {vatGroup?.code && vatGroup.rule.mode !== 'none' && (
                <LineVatCodeBadge rule={vatGroup.rule} code={vatGroup.code} />
              )}
              {line.dimensions &&
                Object.keys(line.dimensions).length > 0 &&
                (line.account_number || line.debit_amount || line.credit_amount) && (
                  <Badge data-ph-mask="" variant="outline" className="font-mono text-xs font-normal">
                    {compactDims(line.dimensions)}
                  </Badge>
                )}
            </>
          )
        }}
        extraColumn={{
          label: t('col_saldo'),
          render: (index) => {
            const accountNumber = lines[index].account_number
            if (!ACCOUNT_NUMBER_RE.test(accountNumber)) return null
            const bal = accountBalances[accountNumber]
            if (bal === null || bal === undefined) {
              return <Skeleton className="ml-auto h-4 w-20" />
            }
            // No balance could be read: no figure (a 0 would read as an
            // empty account).
            if (bal === 'unknown') return null
            // No "kr" in rows, and no wrap: a long saldo never makes its row
            // taller than two short lines. translate="no": a translated page
            // would keep a figure's old value once React updates it.
            const delta = draftDeltas[accountNumber]
            const figure = delta ? (
              <>
                <span className="text-xs">{formatAmount(bal)}</span>
                <span className="text-foreground">→ {formatAmount(roundOre(bal + delta))}</span>
              </>
            ) : (
              formatAmount(bal)
            )
            const figureClass = delta
              ? 'inline-flex flex-col items-end whitespace-nowrap leading-tight'
              : 'whitespace-nowrap'
            // No fiscal period holds the date: there are no period lines to
            // show behind the figure.
            if (!selectedPeriodObj || periodMismatch) {
              return (
                <span translate="no" className={figureClass}>
                  {figure}
                </span>
              )
            }
            return (
              <button
                type="button"
                translate="no"
                onClick={() => setSaldoHistoryAccount(accountNumber)}
                // Enter in the form opens the review (handleFormKeyDown): a
                // figure that opens its own dialog keeps its own activation.
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.stopPropagation()
                }}
                aria-label={t('saldo_history_open', { account: accountNumber, amount: formatAmount(bal) })}
                title={t('saldo_history_open', { account: accountNumber, amount: formatAmount(bal) })}
                className={cn(
                  // ph-no-capture: the label and title name the account and its
                  // saldo, and session replay records attributes as they are
                  // (lib/analytics/replay-masking.ts).
                  'ph-no-capture rounded-sm text-right underline decoration-dotted underline-offset-4 decoration-foreground/25 transition-colors duration-150 hover:text-foreground hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-1 focus-visible:ring-offset-background',
                  figureClass,
                )}
              >
                {figure}
              </button>
            )
          },
        }}
        renderRowActions={(index) => {
          const line = lines[index]
          const vatGroup = lineGroups[index]
          const domesticState = domesticVat.get(index)
          const chartRow = domesticVatRowOf?.(line.account_number)
          // A sale takes svensk moms alone: it has no momskod of its own.
          const sale = domesticState !== undefined && domesticVatKind(line.account_number, chartRow) === 'sale'
          return (
            <>
              {/* The momskod menu shows on some rows only: first, so the
                  dimension button and the bin stay in line on every row.
                  It says "Moms" unless the dimension button needs the room. */}
              {vatGroup && (vatGroup.rule.mode !== 'none' || sale) && (
                <LineVatCodeMenu
                  rule={vatGroup.rule}
                  code={vatGroup.code}
                  onChange={(code) => updateLineVatCode(index, code)}
                  domestic={domesticState && {
                    state: domesticState,
                    onPick: (rate) => splitLineVat(index, rate),
                    kind: sale ? 'sale' : 'purchase',
                    accountRate: sale ? saleVatRateOfAccount(line.account_number, chartRow) : null,
                  }}
                  compact={dimensionsEnabled}
                />
              )}
              {dimensionsEnabled && (
                <div
                  className="relative"
                  ref={dimPopoverRow === index ? dimPopoverRef : undefined}
                >
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setDimPopoverRow(dimPopoverRow === index ? null : index)}
                    className={
                      line.dimensions && Object.keys(line.dimensions).length > 0
                        ? 'text-foreground'
                        : 'text-muted-foreground'
                    }
                    aria-label={t('row_dimensions_aria')}
                    aria-expanded={dimPopoverRow === index}
                    title={t('row_dimensions_aria')}
                  >
                    <HashtagIcon className="h-3.5 w-3.5" />
                  </Button>
                  {dimPopoverRow === index && (
                    <div
                      className={cn(
                        'absolute right-0 top-full z-50 mt-1 w-64 p-3',
                        POPOVER_SURFACE_CLASS,
                        POPOVER_ENTER_CLASS,
                      )}
                      onKeyDown={(e) => {
                        // The comboboxes preventDefault their own Escape
                        // (closing their dropdown): only an unhandled
                        // Escape closes the popover.
                        if (e.key === 'Escape' && !e.defaultPrevented) {
                          e.preventDefault()
                          e.stopPropagation()
                          setDimPopoverRow(null)
                        }
                      }}
                    >
                      <LineDimensionFields
                        stacked
                        dimensions={line.dimensions}
                        onChange={(dimNo, code) => updateLineDimension(index, dimNo, code)}
                        inputClassName="h-8"
                      />
                    </div>
                  )}
                </div>
              )}
            </>
          )
        }}
        readOnlyLines={(index) => {
          // What the line's momskod generates: read-only, follows the line.
          const vatGroup = lineGroups[index]
          if (!vatGroup || vatGroup.generated.length === 0) return undefined
          return {
            title: t('vat_code_generated_title', { account: lines[index].account_number }),
            lines: vatGroup.generated,
          }
        }}
        totals={{
          label: t('sum'),
          debit: shownTotalDebit.toLocaleString('sv-SE', { minimumFractionDigits: 2 }),
          credit: shownTotalCredit.toLocaleString('sv-SE', { minimumFractionDigits: 2 }),
          amountClassName: isBalanced ? 'text-success' : undefined,
        }}
        toolbar={
          <>
            <TemplateApplyButton
              onApply={handleTemplateApply}
              entityType={company?.entity_type}
            />
            {derivedTemplateLines.length >= 2 && (
              <Button variant="outline" onClick={() => setShowSaveTemplate(true)}>
                <BookmarkIcon className="h-3 w-3" />
                {t('save_as_template')}
              </Button>
            )}
          </>
        }
        labels={{
          account: t('col_account'),
          description: t('col_description'),
          descriptionPlaceholder: t('line_description_placeholder'),
          debit: t('col_debit'),
          credit: t('col_credit'),
          addRow: t('add_line'),
          removeRow: t('remove_line'),
        }}
      />

      {/* Document attachments: hidden when editing a draft; underlag is
          managed from the verifikat detail page (JournalEntryAttachments). */}
      {!embedded && !editEntryId && (
        <div className="space-y-2">
          {/* Underlag already in the inbox is picked here instead of
              uploaded again: beside "Ladda upp" on the compact line, beside
              the label above the dashed box. */}
          <div className="flex items-center justify-between gap-2">
            <Label>{t('attachments_label')}</Label>
            {!onPage && pickFromInbox}
          </div>
          <DocumentUploadZone
            files={uploadedFiles}
            onFilesChange={setUploadedFiles}
            dropSurfaceRef={uploadDropSurfaceRef}
            compact={onPage}
            actions={onPage ? pickFromInbox : undefined}
          />
          {pickedInboxDocs.map((doc) => (
            <UnderlagFileRow
              key={doc.document_id}
              name={doc.supplier_name ?? doc.file_name}
              removeLabel={t('attachments_pick_inbox_remove')}
              onRemove={() =>
                setPickedInboxDocs((prev) => prev.filter((d) => d.document_id !== doc.document_id))
              }
            />
          ))}
          <InboxDocumentPicker
            open={inboxPickerOpen}
            onClose={() => setInboxPickerOpen(false)}
            onSelect={(doc) =>
              setPickedInboxDocs((prev) =>
                prev.some((d) => d.document_id === doc.document_id) ? prev : [...prev, doc],
              )
            }
          />
        </div>
      )}

      {shownBalance.difference !== 0 && (
        <p className="text-sm text-foreground/80">
          {t('difference', { amount: formatCurrency(Math.abs(shownBalance.difference)) })}
        </p>
      )}

      {beforeActions?.({ date: entryDate, lines })}

      <div className="flex flex-col items-end gap-1 border-t-hairline pt-3">
        {/* flex-wrap: Rensa + Spara som utkast + Granska & skapa need ~380px,
            wider than the dialog on a phone, and the items-end column pushed
            the overflow off the left edge where it cannot be scrolled to. */}
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {!editEntryId && createsLine}
          {editEntryId ? (
            <Button
              onClick={handleSaveEdit}
              disabled={isSubmitting || isUploading || !canWrite}
              loading={canWrite && isSavingDraft}
              title={!canWrite ? t('read_only_tooltip') : undefined}
            >
              {!canWrite && <LockClosedIcon className="h-4 w-4" />}
              {t('save_edit')}
            </Button>
          ) : (
            <>
              {!embedded && hasContent && (
                <Button
                  variant="ghost"
                  onClick={() => setShowClearConfirm(true)}
                  disabled={isSubmitting || isSavingDraft}
                  title={t('clear_all_tooltip')}
                >
                  <BackspaceIcon className="h-4 w-4" />
                  {t('clear_all')}
                </Button>
              )}
              {/* Draft-saving rides on ?as_draft=true, which only the standard
                  journal-entries endpoint honors. A custom submitUrl (e.g. the
                  bank-transaction /book route) ignores the flag and commits a
                  numbered voucher, so the draft button must not render there. */}
              {!submitUrl && (
                <Button
                  variant="outline"
                  onClick={handleSaveDraft}
                  disabled={isSubmitting || isUploading || !canWrite}
                  loading={canWrite && isSavingDraft}
                  title={!canWrite ? t('read_only_tooltip') : t('save_draft_tooltip')}
                >
                  {!canWrite && <LockClosedIcon className="h-4 w-4" />}
                  {t('save_draft')}
                </Button>
              )}
              <Button
                onClick={handleReview}
                disabled={isSubmitting || isSavingDraft || isUploading || !canWrite}
                title={!canWrite ? t('read_only_tooltip') : undefined}
              >
                {!canWrite && <LockClosedIcon className="h-4 w-4" />}
                {t('review_and_create')}
              </Button>
            </>
          )}
        </div>
        {showValidationHints && (!description || !selectedPeriod || isUploading || periodMismatch || incompleteLineCount > 0 || !isBalanced || hasVatCodeConflict || purchaseVatPending) && (
          <div className="text-xs text-destructive space-y-0.5 text-right">
            {!description && <p>{t('validation_description')}</p>}
            {!selectedPeriod && <p>{t('validation_period')}</p>}
            {periodMismatch === 'no_period' && (
              <p>{preFyClampTarget ? t('validation_pre_fy') : t('validation_no_matching_period')}</p>
            )}
            {isUploading && <p>{t('validation_uploading')}</p>}
            {incompleteLineCount > 0 && (
              <p>{t('validation_incomplete_lines')}</p>
            )}
            {submittableLines.length < 2 && incompleteLineCount === 0 && (
              <p>{t('validation_min_lines')}</p>
            )}
            {/* Complete lines whose sums differ: the press answers with the
                difference, the figure the Differens line above shows. */}
            {!isBalanced && submittableLines.length >= 2 && incompleteLineCount === 0 && (
              <p>{t('validation_unbalanced', { amount: formatCurrency(Math.abs(shownBalance.difference)) })}</p>
            )}
            {hasVatCodeConflict && (
              <p>{t('validation_vat_code_conflict', { accounts: vatCodeConflicts.join(', ') })}</p>
            )}
            {purchaseVatPending && <p>{t('validation_purchase_vat_pending')}</p>}
          </div>
        )}
      </div>
      </>
      )}

      {/* Save the current kontering as a reusable template. Amounts are stored
          as ratios of the total, so the user picks a fresh amount when applying
          the mall later. The shared TemplateForm re-seeds from the derived lines
          each time the dialog opens (Radix unmounts its content when closed). */}
      <Dialog open={showSaveTemplate} onOpenChange={setShowSaveTemplate}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('save_template_dialog_title')}</DialogTitle>
            <DialogDescription>{t('save_template_dialog_description')}</DialogDescription>
          </DialogHeader>
          {showSaveTemplate && (
            <TemplateForm
              mode="create"
              entityLabels={{
                all: tTpl('entity_all'),
                enskild_firma: tTpl('entity_enskild_firma'),
                aktiebolag: tTpl('entity_aktiebolag'),
              }}
              initialTemplate={{
                id: '',
                company_id: null,
                team_id: null,
                created_by: null,
                name: description.trim(),
                description: '',
                category: 'other',
                entity_type: company?.entity_type ?? 'all',
                lines: derivedTemplateLines,
                is_system: false,
                is_active: true,
                created_at: '',
                updated_at: '',
              } satisfies BookingTemplateLibrary}
              onSaved={() => setShowSaveTemplate(false)}
            />
          )}
        </DialogContent>
      </Dialog>

      <ActivateAccountsDialog
        open={activationDialog.open}
        accountNumbers={activationDialog.accountNumbers}
        onConfirm={confirmActivation}
        onCancel={cancelActivation}
        onCreateUnknown={(num) => {
          cancelActivation()
          const lineIndex = lines.findIndex((l) => l.account_number === num)
          setCreatingAccountForLine(lineIndex >= 0 ? lineIndex : null)
          setCreateAccountPrefill(num)
        }}
      />

      <AddAccountDialog
        open={creatingAccountForLine != null}
        onOpenChange={(next) => {
          if (!next) {
            setCreatingAccountForLine(null)
            setCreateAccountPrefill('')
          }
        }}
        {...splitCreateAccountPrefill(createAccountPrefill)}
        onCreated={handleAccountCreated}
      />

      <ConfirmationDialog
        open={showReview && !bare}
        onOpenChange={setShowReview}
        onConfirm={handleConfirm}
        isSubmitting={isSubmitting}
        autoFocusConfirm
        title={
          !embedded && nextVoucherNumber != null
            ? t('review_title_with_voucher', { voucher: formatVoucher({ voucher_series: voucherSeries, voucher_number: nextVoucherNumber }) })
            : t('review_title')
        }
        warningText={embedded ? '' : t('review_warning')}
      >
        {(dateNoticeLine || selectedPeriodLocked) && (
          <div className="mb-4 space-y-1">
            {dateNoticeLine}
            {selectedPeriodLocked && <AttnLine>{t('review_period_locked')}</AttnLine>}
          </div>
        )}
        <JournalEntryReviewContent
          periodName={periods.find((p) => p.id === selectedPeriod)?.name || ''}
          entryDate={entryDate}
          description={description}
          notes={notes || undefined}
          voucherSeries={!embedded ? voucherSeries : undefined}
          lines={bookedLines}
          attachmentCount={attachedUnderlagCount}
          showBalanceBadge={!embedded}
          hideDate={!!embedded}
        />
      </ConfirmationDialog>

      {/* Warning dialog when no documents attached */}
      <ConfirmationDialog
        open={showNoDocWarning && !bare}
        onOpenChange={setShowNoDocWarning}
        onConfirm={() => {
          setShowNoDocWarning(false)
          setShowReview(true)
        }}
        isSubmitting={false}
        autoFocusConfirm
        title={t('no_doc_dialog_title')}
        warningText={t('no_doc_dialog_warning')}
        confirmLabel={t('no_doc_confirm')}
      >
        <div className="space-y-5">
          <div className="text-sm text-muted-foreground">
            {t('no_doc_body')}
          </div>
          {noDocChoice}
        </div>
      </ConfirmationDialog>

      <CreatePeriodDialog
        open={showCreatePeriod}
        onOpenChange={setShowCreatePeriod}
        entryDate={entryDate}
        periods={periods}
        onCreated={() => void invalidateReferenceData('ref:fiscal-periods')}
      />

      {/* Clear-all confirmation */}
      <Dialog open={showClearConfirm} onOpenChange={setShowClearConfirm}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('clear_all_confirm_title')}</DialogTitle>
            <DialogDescription>{t('clear_all_confirm_body')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowClearConfirm(false)}>
              {t('clear_all_cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                handleClearAll()
                setShowClearConfirm(false)
              }}
            >
              <BackspaceIcon className="h-4 w-4" />
              {t('clear_all_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* The posted lines behind the saldo figure: the account's huvudbok
          from the fiscal period's first day through the voucher's date. */}
      {saldoHistoryAccount && typeof saldoHistoryBalance === 'number' && selectedPeriodObj && !periodMismatch && (
        <AccountHistoryDialog
          accountNumber={saldoHistoryAccount}
          accountName={accountNameMap[saldoHistoryAccount]}
          periodId={selectedPeriodObj.id}
          fromDate={selectedPeriodObj.period_start}
          toDate={entryDate}
          balance={saldoHistoryBalance}
          onClose={() => setSaldoHistoryAccount(null)}
        />
      )}

      <VoucherWarningsDialog
        warnings={voucherWarnings}
        processing={isSubmitting}
        onCancel={() => {
          setVoucherWarnings(null)
          warningsForceRef.current = null
        }}
        onConfirm={handleConfirmWarnings}
      />

      <DuplicateBookingDialog
        candidate={duplicateCandidate}
        processing={isSubmitting}
        onCancel={() => setDuplicateCandidate(null)}
        onBookAnyway={handleBookAnyway}
        matchTransaction={duplicateMatchTransaction ?? null}
        onMatched={
          onDuplicateMatched
            ? (_transactionId, journalEntryId) => {
                setDuplicateCandidate(null)
                onDuplicateMatched(journalEntryId)
              }
            : undefined
        }
      />
    </div>
  )

  if (embedded || bare) {
    return formContent
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('card_title')}</CardTitle>
      </CardHeader>
      <CardContent>
        {formContent}
      </CardContent>
    </Card>
  )
}
