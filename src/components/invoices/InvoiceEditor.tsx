'use client'

import { isLedgerCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { Fragment, useState, useEffect, useRef, useMemo, useCallback, useId } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { createClient } from '@/lib/supabase/client'
import { useForm, useFieldArray, Controller, type FieldErrors } from 'react-hook-form'
import { Reorder } from 'motion/react'
import { SortableRow } from '@/components/ui/sortable-row'
import { AutoGrowTextarea } from '@/components/invoices/AutoGrowTextarea'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { format } from 'date-fns'
import { POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS } from '@/components/ui/popover-surface'
import { Input } from '@/components/ui/input'
import { RowNumberInput } from '@/components/invoices/RowNumberInput'
import { TagInput } from '@/components/ui/tag-input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Badge, badgeVariants } from '@/components/ui/badge'
import { HelpPopover } from '@/components/ui/help-popover'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { useHeaderFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { cn, formatCurrency, formatDate, formatWholeKr, withTimeout } from '@/lib/utils'
import { HOVER_REVEAL_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import {
  deriveInvoiceVatHeader,
  explainVatTreatment,
  getVatRules,
  requiresSwedishVatAcknowledgement,
  resolveInvoiceVatRules,
  type InvoiceVatOverride,
} from '@/lib/invoices/vat-rules'
import { NO_VAT_STATEMENT } from '@/lib/invoices/invoice-vat-override'
import { explainRegistrationVat, type RegistrationSale } from '@/lib/invoices/registration-vat-rules'
import {
  accountsInRegistrations,
  offeredRegistrations,
  pickedRegistration,
  registrationBookedRows,
  registrationChoiceFor,
  registrationChoiceOf,
  registrationProblem,
  registrationRowChoices,
  registrationRowProblem,
  registrationSaleNeedsDestination,
  registrationStatement,
  shownRegistrationAccount,
  type RegistrationChoice,
  type RegistrationRowProblem,
} from '@/lib/invoices/editor/registration-choice'
import { buildSummaryVatLines } from '@/lib/invoices/editor/summary-vat'
import {
  articleLineRate,
  lineArticleFacts,
  lineArticleType,
  rateForArticlePick,
  rateForLineFactsChange,
  registrationVatRatePlan,
  resolveLineVatRates,
  planCustomerSwitchVatSnap,
  planRegistrationSnap,
  planVatPlanSnap,
  vatRateLabel,
  type LineDefaults,
  type LineVatRatePlan,
  FALLBACK_VAT_RATE,
} from '@/components/invoices/line-vat-rates'
import { VatTreatmentNotice, pickVatWarningMessage } from '@/components/invoices/VatTreatmentNotice'
import { GoodsDestinationField } from '@/components/invoices/GoodsDestinationField'
import { InvoiceDesignField, useOfferedInvoiceDesigns } from '@/components/invoices/InvoiceDesignField'
import { InvoiceVatRegistrationField } from '@/components/invoices/InvoiceVatRegistrationField'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError } from '@/components/ui/empty-state'
import { deriveSwedishVatNumber } from '@/lib/vat/vat-number'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'
import { Checkbox } from '@/components/ui/checkbox'
import {
  defaultGronTeknikWorkType,
  deriveNextStep,
  deriveRequiresHousing,
  filterArticleSuggestions,
  isComposingKey,
  resolveEntryKey,
  type EntryGhostCell,
  type EntryKeyAction,
  planDueDateSync,
  planCustomerTermsFill,
  type NextStep,
} from '@/components/invoices/invoice-editor-flow'
import { sortArticles } from '@/lib/articles/sort'
import { articleLineName, documentLanguageOf, planArticleNameSwap, type DocumentLanguage } from '@/lib/articles/line-name'
import {
  articleLinePrice,
  articlePriceOnCurrencyChange,
  linesHaveAmounts,
  savedPriceOrigin,
  type LinePriceOrigin,
} from '@/lib/articles/line-price'
import { ArticlePriceNote } from '@/components/articles/ArticlePriceNote'
import ArticleCombobox from '@/components/invoices/ArticleCombobox'
import { DeductionBuyersFields, buyerNameFieldId } from '@/components/invoices/DeductionBuyersFields'
import { isCustomerName } from '@/lib/invoices/deduction-buyers'
import { buyerFormRows, buyerFormState, isSharing, removeBuyer, startSharing } from '@/lib/invoices/deduction-buyers-form'
import { dropsOwnDeduction, ownDeductionField, typedOwnDeduction } from '@/lib/invoices/own-deduction-form'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { computeLineNet, computeLineVat, hasLineDiscount } from '@/lib/bookkeeping/invoice-line-amounts'
import { Dialog, DialogContent, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import {
  BuildingLibraryIcon,
  CalendarDaysIcon,
  ChevronDownIcon,
  CubeIcon,
  EllipsisVerticalIcon,
  HashtagIcon,
  PercentBadgeIcon,
  PlusIcon,
  SpinnerIcon,
  TrashIcon,
  XMarkIcon,
} from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useFiledVatPeriod } from '@/lib/hooks/use-filed-vat-period'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useUnsavedChanges } from '@/lib/hooks/use-unsaved-changes'
import CustomerForm from '@/components/customers/CustomerForm'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { EditCustomerDialog } from '@/components/customers/EditCustomerDialog'
import { BankDetailsSetupForm } from '@/components/invoices/BankDetailsSetupForm'
import { InvoicePaymentDetailsPanel } from '@/components/invoices/InvoicePaymentDetailsPanel'
import { FirstInvoiceLogoPrompt } from '@/components/invoices/FirstInvoiceLogoPrompt'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import {
  useAccounts,
  useArticles,
  useCompanySettings,
  useCustomers,
  useFiscalPeriods,
  usePaymentBankLedger,
  useVatRegistrations,
} from '@/lib/reference-data/hooks'
import { invoiceEmailTextOf } from '@/lib/invoices/invoice-email-text'
import { isInvoiceTypeEnabled } from '@/lib/invoices/invoice-type-toggles'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import {
  DEDUCTION_TYPES,
  GRON_TEKNIK_WORK_TYPES,
  ROT_WORK_TYPES,
  RUT_WORK_TYPES,
  articleDeductionPrefill,
  computeInvoiceDeductionTotal,
  computeLineDeductions,
  deductionCapWarnings,
  deductionLineIssues,
  deductionTypeForWorkType,
  gronTeknikWorkType,
  laborCostShare,
  ownDeductionIssue,
  SCHABLON_WORK_TYPES,
  type DeductionType,
  type PriorYearDeductions,
} from '@/lib/bookkeeping/rot-rut-rules'
import { UNDECRYPTABLE_PERSONAL_NUMBER_MASK } from '@/lib/customers/mask-personal-number'
import { multiplyOre, ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { oreRoundingAccountOff } from '@/lib/bookkeeping/ledger-carried-sek'
import { selfBilledSaleAmounts } from '@/lib/invoices/self-billed-amounts'
import { selfBilledDocumentVoucherId } from '@/lib/invoices/self-billed-document'
import { INKORG_HREF } from '@/lib/inkorg/flag'
import { forgetToBookRows } from '@/components/bookkeeping/to-book-cache'
import { customerForSelfBilled, type SelfBilledInboxSource, type SelfBilledReadingRow } from '@/components/invoices/editor/self-billed-reading'
import { isFiscalYear } from '@/lib/invariants'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import AccrualPeriodControl from '@/components/bookkeeping/AccrualPeriodControl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import {
  DEFAULT_DEFERRED_REVENUE_ACCOUNT,
  type AccrualPanelValue,
} from '@/lib/bookkeeping/accruals/account-suggestions'
import { countCalendarMonths, invoiceMonthOnlyAccrualRows } from '@/lib/bookkeeping/accruals/compute'
import { accrualCopyTargets, invoiceLineAccrualRefusals } from '@/lib/bookkeeping/accruals/line-eligibility'
import {
  cashAccountPayee,
  invoicePayeeAccountLabel as payeeAccountLabel,
  isUsableInvoicePayee,
} from '@/lib/cash-accounts/invoice-payee-rules'
import { chooseForeignInvoicePayee } from '@/lib/invoices/choose-foreign-payee'
import {
  carriedInvoiceVat,
  carriesOwnVat,
  statedInvoiceVat,
  type GoodsDestinationChoice,
  type InvoiceCopyInitial,
} from '@/lib/invoices/copy-invoice'
import {
  DELIVERY_ADDRESS_MAX_LENGTH,
  EMPTY_DELIVERY_ADDRESS_FORM,
  deliveryAddressFormValues,
  normalizeDeliveryAddress,
} from '@/lib/invoices/delivery-address'
import { postalPlaceLine } from '@/lib/invoices/postal-address'
import { getCountryName, getCountryOptions } from '@/lib/vat/country-codes'
import { isInvoiceLinePostingAccount } from '@/lib/invoices/posting-account'
import UnitPicker from '@/components/invoices/UnitPicker'
import {
  buildInvoiceWritePayload,
  buildSelfBilledPayload,
  domesticReverseChargeStatement,
  hasDimensionValues,
  selfBilledQuantityRefusals,
} from '@/lib/invoices/editor-payload'
import { InvoiceEditorShell, type EditorPane } from '@/components/invoices/editor/InvoiceEditorShell'
import { InvoiceEditorShellSkeleton } from '@/components/invoices/editor/InvoiceEditorShellSkeleton'
import { EditorTopBar, channelMark, type TopBarMenuEntry } from '@/components/invoices/editor/EditorTopBar'
import { EditorPreviewPane } from '@/components/invoices/editor/EditorPreviewPane'
import { EditorEmailPreview, type EmailTextOverride } from '@/components/invoices/editor/EditorEmailPreview'
import { EditorStatusLine } from '@/components/invoices/editor/EditorStatusLine'
import { SendConfirmDialog, type ConfirmVoucher } from '@/components/invoices/editor/SendConfirmDialog'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import type { InvoiceAttachmentFile, InvoiceAttachmentsTarget } from '@/components/invoices/InvoiceAttachmentsSection'
import { offersInvoiceAttachments } from '@/lib/invoices/invoice-attachment-limits'
import { useInvoicePdfPreview } from '@/components/invoices/editor/use-editor-previews'
import {
  CHANNEL_BLOCK_KEYS,
  emailPreviewBlock,
  isMailboxChannel,
  resolveChannelOptions,
  resolveEffectiveChannel,
  resolveMailboxReady,
  resolvePeppolChannel,
  type ChannelContext,
  type EditorChannel,
  type MailboxChannel,
  type PeppolSending,
} from '@/lib/invoices/editor/channel'
import { fetchPeppolSending } from '@/lib/invoices/editor/peppol-sending'
import { sendOrderForCustomer } from '@/lib/invoices/send-order'
import { countTextRowsLeftOutOfPeppol } from '@/lib/invoices/peppol-lines'
import { buyerPeppolRecipientLabel } from '@/lib/invoices/peppol-recipient-label'
import { DIGITAL_MAILBOX_PROVIDER_NAMES, fetchActiveSendingProviders } from '@/lib/digital-mailboxes/sending-status'
import {
  booksOnIssue as resolveBooksOnIssue,
  resolveEditorMenu,
  resolvePrimaryAction,
  resolveSendLabel,
  type EditorIntent,
} from '@/lib/invoices/editor/primary-action'
import { resolveEditorStatusLine } from '@/lib/invoices/editor/status-line'
import { resolveTopBarMeta } from '@/lib/invoices/editor/top-bar-meta'
import { buildEditorPreviewRequest, previewRateKey, previewRateKeyOfBody, withQuoteValidity } from '@/lib/invoices/editor/preview-request'
import {
  draftAccrualEntryDates,
  proposeDraftCashLines,
  proposeDraftSendLines,
  type DraftVoucherInput,
} from '@/lib/invoices/editor/voucher-preview'
import { isPaidAtIssueAccount, paidAtIssueBlockReason } from '@/lib/invoices/paid-at-issue'
import { persistAndSend } from '@/lib/invoices/editor/send-sequence'
import { isUnconfirmedSend } from '@/lib/invoices/unconfirmed-send'
import { preIssueRefusal } from '@/lib/invoices/editor/pre-issue-refusal'
import { sellerAndPartiesRefusal } from '@/lib/invoices/issuable'
import {
  continueInvoiceSeries,
  readNextNumberPreview,
  type NextNumberPreview,
  type SeriesContinuation,
} from '@/lib/invoices/next-number-preview'
import { hasRequiredSellerVatNumber } from '@/lib/invoices/seller-vat-number'
import { invoicePartiesVerdict } from '@/lib/invoices/invoice-parties'
import { InvoicePartiesNotice } from '@/components/invoices/InvoicePartiesNotice'
import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import {
  cardEditReplans,
  customerCardReference,
  customerChangedForReference,
  planMarkingPrefill,
  planYourReferencePrefill,
} from '@/lib/invoices/editor/customer-reference'
import {
  invoiceDateLock,
  resolveDetailsChips,
  resolveDetailsExpansion,
  termDays,
  type DetailsChip,
  type DetailsReason,
} from '@/lib/invoices/editor/details'
import {
  compactDimensions,
  deductionsAvailable as resolveDeductionsAvailable,
  defaultLaborHours,
  rowOptionBadges,
  shouldShowDeductionColumn,
  shouldShowVatColumn,
  type RowBadge,
} from '@/lib/invoices/editor/rows'
import {
  inclVatReadout,
  parseInclVatPrice,
  syncInclVatEntry,
  unitPriceFromInclVat,
  type InclVatEntry,
} from '@/lib/invoices/editor/price-incl-vat'
import { amountOnlyLineIssue, canMarkAmountOnly, printsAmountOnly } from '@/lib/invoices/amount-only-line'
import {
  buildEditorPaymentSummary,
  describeEditorPaymentSummary,
  foreignPayeeChoice,
  paymentReason,
  paymentTermsTexts,
  type EditorPaymentSummaryInput,
} from '@/lib/invoices/editor/payment-summary'
import { companyWithInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { formatSwishForDisplay } from '@/lib/invoices/payment-rows'
import { EditorSection } from '@/components/invoices/editor/EditorSection'
import { useClaimNavRow } from '@/components/dashboard/nav-row-claim'
import { DetailsChips } from '@/components/invoices/editor/DetailsChips'
import { PaymentSummary } from '@/components/invoices/editor/PaymentSummary'
import { PaymentPanel, type PaymentPanelScope } from '@/components/invoices/editor/PaymentPanel'
import { isMaskedPersonalNumber } from '@/lib/customers/mask-personal-number'
import { EMAIL_PATTERN, parseInvoiceRecipientText, resolveInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'
import {
  CURRENCIES,
  INVOICE_QR_MODES,
  type Article,
  type CashAccount,
  type CompanySettings as CompanySettingsRow,
  type CreateCustomerInput,
  type Currency,
  type Customer,
  type EntityType,
  type Invoice,
  type InvoiceDocumentType,
  type InvoiceItem,
  type InvoicePayeeDefault,
  type InvoiceQrMode,
} from '@/types'
import { addDaysIso, todayIsoStockholm, invoiceDueDate } from '@/lib/dates/iso'
import { consumerInvoiceTerms } from '@/lib/invoices/consumer-credit'
import { lineQuantityIssue } from '@/lib/invoices/line-quantity'
import { registrationMissingFromSetting, registryRegistrationsOf } from '@/lib/company/registry-registrations'

const currencies: readonly Currency[] = CURRENCIES

// Payment term used before a customer default or a hand-picked due date says
// otherwise. 30 dagar netto is the Swedish B2B norm.
const DEFAULT_PAYMENT_TERM_DAYS = 30

// A draft invoice + its line items, as fetched for the edit flow.
export type InvoiceForEdit = Invoice & { items: InvoiceItem[] }

// The one-screen editor (/invoices/new, /invoices/[id]/edit): the form on
// the left, the live PDF and email on the right, sent from the top bar
// through one confirm dialog. `create` starts empty, `copy` from another
// invoice, `edit` from an existing DRAFT (saved via PATCH; sending it is in
// the caret menu).
export type InvoiceEditorProps = (
  | { mode?: 'create' }
  | { mode: 'edit'; initial: InvoiceForEdit }
  | { mode: 'copy'; initial: InvoiceCopyInitial }
) & {
  /** Open with the självfaktura tab preselected (the "Självfaktura" entry in
   *  the invoice list's split button). Create mode only. */
  initialSelfBilled?: boolean
  /** Open with this document type preselected (the "Ny offert" entry in the
   *  invoice list's split button). Create mode only. */
  initialDocumentType?: InvoiceDocumentType
  /** A received självfaktura registered from an Inkorg document (PH 325):
   *  the form opens filled in from its reading, and the document is put on
   *  the registration's verifikat. Create mode with initialSelfBilled only. */
  selfBilledFromInbox?: SelfBilledInboxSource
  /** Open with this customer chosen (a customer card's Ny faktura), once the
   *  company's own customer list holds it; an id it never holds is ignored.
   *  Create mode only. */
  initialCustomerId?: string
}

/** A row read off a självfaktura, as the form holds a product row. */
function selfBilledReadingFormItem(row: SelfBilledReadingRow) {
  return {
    line_type: 'product' as const,
    description: row.description,
    quantity: row.quantity,
    unit: row.unit,
    unit_price: row.unit_price,
    discount_percent: null,
    vat_rate: row.vat_rate,
    article_id: null,
    sales_order_item_id: null,
    revenue_account: null,
    deduction_type: null,
    labor_hours: null,
    work_type: null,
    housing_designation: null,
    apartment_number: null,
    brf_org_number: null,
    accrual_period_start: null,
    accrual_period_end: null,
    accrual_balance_account: null,
    dimensions: null,
  }
}

// Subset of Article fields the line picker needs to pre-fill a row.
type ArticleOption = Pick<
  Article,
  'id' | 'article_number' | 'name' | 'name_en' | 'type' | 'unit' | 'price_excl_vat' | 'vat_rate' | 'revenue_account' | 'currency' | 'housework_type'
>

// Borderless in-table cell input: quiet at rest, beige on hover, ringed on
// focus. rounded-sm: nested leaf inside the rows surface (radius ladder).
const CELL_INPUT_CLASS =
  'rounded-sm border border-transparent bg-transparent px-2 py-1 text-[13px] transition-colors duration-150 hover:bg-secondary/60 focus-visible:bg-background focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring placeholder:text-muted-foreground/60'

// Ghost cell in the entry row: previews the append default in the italic
// muted tone, hovers like a cell input so it reads as clickable.
const ENTRY_GHOST_CLASS =
  'rounded-sm border border-transparent bg-transparent px-2 py-1 text-[13px] italic text-muted-foreground tabular-nums transition-colors duration-150 hover:bg-secondary/60 cursor-text'

// The add-row links under the table. Quiet links on desktop, inflated to a
// 40px touch target on coarse pointers: on Android they are the only way into
// a row (issue #2447), so they have to be comfortably tappable.
const ADD_ROW_LINK_CLASS = cn(
  QUIET_LINK_CLASS,
  'inline-flex items-center pointer-coarse:min-h-10',
)

// Row-control icon button: 24px visual hit area in dense rows (per the row
// chrome decision), inflated to a 40px touch target on coarse pointers.
const ROW_ICON_BUTTON_CLASS =
  'flex min-h-6 min-w-6 items-center justify-center rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:bg-secondary/60 hover:text-foreground pointer-coarse:min-h-10 pointer-coarse:min-w-10'

// Compact borderless Select trigger for in-table cells (unit, VAT).
const CELL_SELECT_TRIGGER_CLASS =
  'h-7 w-auto gap-1 rounded-sm border-transparent bg-transparent px-2 py-1 text-[13px] shadow-none hover:bg-secondary/60 tabular-nums'

// Antal and Enhet share one cell: one hover and focus surface around the
// quantity input and the unit picker, so "6 tim" reads as one value.
const QTY_UNIT_CELL_CLASS =
  'flex items-center rounded-sm border border-transparent transition-colors duration-150 hover:bg-secondary/60 focus-within:bg-background focus-within:ring-1 focus-within:ring-ring'
const QTY_UNIT_INPUT_CLASS =
  'min-w-0 bg-transparent py-1 text-[13px] tabular-nums focus-visible:outline-none placeholder:text-muted-foreground/60'

// The rows' query container: the row layout follows the rows' own width, not
// the viewport's. It also sets the row menu's track, --row-icon: 24px, and
// 40px on a touch screen, where ROW_ICON_BUTTON_CLASS is 40px wide.
const ROWS_CONTAINER_CLASS = '@container [--row-icon:1.5rem] pointer-coarse:[--row-icon:2.5rem]'

// The row table's columns: Beskrivning, Antal (with Enhet), à-pris, then Moms
// and Avdrag only when they say something, Belopp and the row menu. Literal
// classes so Tailwind sees every variant. Antal is wide enough for three
// digits beside the longest suggested unit's picker ("månad").
// Under 30rem of rows (a phone) the columns do not fit side by side: the
// description takes a line of its own, Antal, à-pris, Belopp and the menu
// the second, and Moms and Avdrag, when shown, a third under Antal and
// à-pris. The ROW_CELL_* classes place those cells; the head and the entry
// row use them too, so every label stays over its cell.
const ROW_GRID_BASE =
  'grid grid-cols-[minmax(6rem,1fr)_6.5rem_4.5rem_5rem_var(--row-icon)] @max-[30rem]:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_5rem_var(--row-icon)] items-center gap-1'
const ROW_GRID_ONE_EXTRA =
  'grid grid-cols-[minmax(6rem,1fr)_6.5rem_4.5rem_4rem_5rem_var(--row-icon)] @max-[30rem]:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_5rem_var(--row-icon)] items-center gap-1'
const ROW_GRID_TWO_EXTRA =
  'grid grid-cols-[minmax(6rem,1fr)_6.5rem_4.5rem_4rem_4rem_5rem_var(--row-icon)] @max-[30rem]:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_5rem_var(--row-icon)] items-center gap-1'
const ROW_CELL_DESCRIPTION_CLASS = '@max-[30rem]:col-span-full'
const ROW_CELL_AMOUNT_CLASS = '@max-[30rem]:col-start-3 @max-[30rem]:row-start-2'
const ROW_CELL_MENU_CLASS = '@max-[30rem]:col-start-4 @max-[30rem]:row-start-2'
// A head over a cell input takes the input's box (CELL_INPUT_CLASS: a 1px
// border, px-2), so the head's text edge meets the text typed under it.
const ROW_HEAD_INPUT_CLASS = 'border border-transparent px-2'

// The quiet field look of the one-line note and the claim fields.
const FIELD_LABEL_CLASS = 'text-[13px] font-normal'
const FIELD_HINT_CLASS = 'text-xs text-muted-foreground'

// The Avdrag cell: a quiet picker in the row, like the Moms cell.
const DEDUCTION_CELL_CLASS =
  'inline-flex h-7 items-center gap-1 rounded-sm px-1 text-[13px] transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'

// Anteckning: one line that grows with the text, in the field look.
const NOTE_INPUT_CLASS =
  'w-full rounded-lg px-4 py-2 text-[13px] transition-colors duration-150 placeholder:text-muted-foreground/60 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20 bg-control shadow-raised'

// Sentinel for "the company default" in the payee select: an empty option
// value renders as the placeholder in Radix Select.
const PAYEE_DEFAULT = '__default__'
// The Land picker's "Kundens land": the delivery address states no country of
// its own ('' in the form, null stored).
const DELIVERY_COUNTRY_CUSTOMER = '__customer__'
const GOODS_DESTINATION_ID = 'invoice-goods-destination'

// The intents that go through the confirm dialog: a send, a create without
// sending, or a kontantfaktura issued already paid (all lock a number).
type ConfirmIntent = Extract<EditorIntent, { kind: 'send' } | { kind: 'create' } | { kind: 'issue_paid' }>

// The one VAT treatment the editor states for the invoice itself (crm#1007):
// omvänd betalningsskyldighet for construction services (ML 16 kap. 13 §).
const DOMESTIC_REVERSE_CHARGE: InvoiceVatOverride = { ...NO_VAT_STATEMENT, vat_treatment: 'reverse_charge_domestic' }
// The treatment a räntefaktura draft carries (Skapa räntefaktura on the
// Dröjsmålsränta page): no Swedish VAT, lines on 8313. The editor never sets
// it; a draft that has it keeps it, and the server keeps it on every save.
const OUTSIDE_SCOPE: InvoiceVatOverride = { ...NO_VAT_STATEMENT, vat_treatment: 'outside_scope' }

/**
 * The editor. A draft or a copy made under a VAT registration in another
 * country opens once that registration is read: its rates and accounts come
 * from it, and without it the form would be a Swedish invoice that a save
 * takes off the registration.
 */
export default function InvoiceEditor(props: InvoiceEditorProps = { mode: 'create' }) {
  const { registrations, isLoading, error, refresh } = useVatRegistrations()
  const tRegistrations = useTranslations('vat_registrations')
  const madeUnder =
    props.mode === 'edit'
      ? props.initial.vat_registration_id
      : props.mode === 'copy'
        ? props.initial.vat_statement?.vat_registration_id
        : null
  if (madeUnder && !registrations.some((row) => row.vat_registration_id === madeUnder)) {
    return isLoading && !error ? (
      <InvoiceEditorShellSkeleton />
    ) : (
      <div className="px-4 pt-4 md:px-6">
        <LoadError title={tRegistrations('load_failed')} onRetry={() => void refresh()} />
      </div>
    )
  }
  return <InvoiceEditorForm {...props} />
}

function InvoiceEditorForm(props: InvoiceEditorProps) {
  // Edit mode pre-fills the form from an existing draft and saves via PATCH.
  const isEditMode = props.mode === 'edit'
  const isCopyMode = props.mode === 'copy'
  const initial = props.mode === 'edit' ? props.initial : null
  const copyInitial = props.mode === 'copy' ? props.initial : null
  // Only a draft being edited keeps a choice of its own; a copy starts from
  // the company setting like any new invoice (lib/invoices/copy-invoice.ts).
  const initialOreRounding = initial?.ore_rounding
  const router = useRouter()
  const pathname = usePathname()
  const { toast, dismiss } = useToast()
  const { canWrite } = useCanWrite()
  const { company, role, isSandbox } = useCompany()
  // The invoicing-only role reaches the invoice routes and nothing around
  // them (lib/auth/invoicer-role.ts): the reads below that the server
  // refuses for it (payee accounts, mailbox and Peppol status, the payment
  // link status, bilagor) are left out, and the editor behaves as it does
  // when such a read fails (for #206).
  const isInvoicer = isInvoicerRole(role)
  const hasEmailSend = useEmailSending()
  const supabase = createClient()
  const locale = useLocale() as ErrorLocale
  const t = useTranslations('invoice_editor')
  const tShell = useTranslations('invoice_editor_shell')
  const tForm = useTranslations('invoice_editor_form')
  const tPay = useTranslations('invoice_editor_pay')
  const tSend = useTranslations('invoice_send_dialog')
  const tNav = useTranslations('nav')
  const tVat = useTranslations('vat_treatment_notice')
  const tRegistrations = useTranslations('vat_registrations')
  const ts = useTranslations('self_billing')
  const ta = useTranslations('accruals')
  const tCommon = useTranslations('common')
  // Owner/admin: extra email copies (as in SendInvoiceDialog) and payment
  // details set up from the status line.
  const isCompanyAdmin = role === 'owner' || role === 'admin'
  // Normal customer invoice (default) or a received self-billing invoice
  // (mottagen självfaktura, ML 17 kap 15§). The mode is chosen upstream in
  // the Ny faktura split button (?self=1) and is fixed for the editor's
  // lifetime: the two flows are separate views, not tabs (product call
  // 2026-08-17). Self-billing is never available when editing a draft.
  const mode: 'invoice' | 'self_billed' =
    props.initialSelfBilled && !isEditMode ? 'self_billed' : 'invoice'
  // Registered from an Inkorg document (PH 325): fixed for the editor's lifetime, like the mode.
  const fromInbox = mode === 'self_billed' && !isCopyMode ? props.selfBilledFromInbox ?? null : null
  // What was read, for the effects that fill the dates once (a ref: it never changes).
  const inboxReadingRef = useRef(fromInbox?.values ?? null)
  const createDocumentType: InvoiceDocumentType =
    !isEditMode && !isCopyMode && !props.initialSelfBilled && props.initialDocumentType
      ? props.initialDocumentType
      : 'invoice'
  // Company-wide opt-in from the invoice settings page: the whole payment
  // link section (manual field + Stripe auto toggle) stays hidden until the
  // company enables it. The send routes enforce the same setting server-side
  // (maybeCreatePaymentLinkForInvoice), so this is presentation, not the gate.
  const [paymentLinksEnabled, setPaymentLinksEnabled] = useState(false)
  // An already-linked invoice keeps showing the section even when the
  // setting is off, so the user can still see or clear the old link.
  const hasExistingPaymentLink = Boolean(initial?.payment_link_url)
  // Active Stripe connection: drives the "auto payment link" toggle in the
  // payment link section. Absent extension or no connection → toggle hidden.
  const [stripeConnected, setStripeConnected] = useState(false)
  useEffect(() => {
    if (!paymentLinksEnabled || isInvoicer) return
    if (!ENABLED_EXTENSION_IDS.has('stripe')) return
    let cancelled = false
    fetch('/api/extensions/ext/stripe/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.connection?.status === 'active') setStripeConnected(true)
      })
      .catch(() => {}) // no status read: the automatic payment link toggle stays hidden, as without Stripe
    return () => {
      cancelled = true
    }
  }, [paymentLinksEnabled, isInvoicer])
  // Edit mode: the draft's stored ROT/RUT personnummer, in display form
  // (YYYYMMDD-XXXX). The row only carries ciphertext + last four digits, and
  // the mask must come from the server so the browser never holds both
  // halves of the number. Read once per draft; the hint shows it.
  // The same for each buyer of a draft whose deduction several share.
  const storedPersonnummerId =
    initial?.deduction_personnummer_last4 || initial?.deduction_buyers?.length ? initial.id : null
  const [storedPersonnummerMasked, setStoredPersonnummerMasked] = useState<string | null>(null)
  const [storedBuyerNumbers, setStoredBuyerNumbers] = useState<ReadonlyMap<string, string | null>>(new Map())
  useEffect(() => {
    if (!storedPersonnummerId) return
    let cancelled = false
    fetch(`/api/invoices/${encodeURIComponent(storedPersonnummerId)}/rot-rut`)
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: {
        data?: {
          deduction_personnummer_masked?: string | null
          deduction_buyers?: Array<{ id: string; personnummer_masked: string | null }> | null
        }
      } | null) => {
        if (cancelled) return
        setStoredPersonnummerMasked(payload?.data?.deduction_personnummer_masked ?? null)
        setStoredBuyerNumbers(
          new Map((payload?.data?.deduction_buyers ?? []).map((buyer) => [buyer.id, buyer.personnummer_masked])),
        )
      })
      .catch(() => {}) // no mask read: the hint shows without the number, never the digits
    return () => {
      cancelled = true
    }
  }, [storedPersonnummerId])

  // The item schema is memoised on translations only; whether ROT/RUT claim
  // completeness applies depends on the document type (proformas, delivery
  // notes and self-billing have no deduction model and the strip never
  // renders), so read that through a ref at validation time.
  const rotRutCompletenessAppliesRef = useRef(false)

  const schema = useMemo(() => {
    const itemSchema = z.object({
      // 'text' rows carry only a (possibly empty) description: a free-text or
      // blank spacer line. Product rows keep the original requirements,
      // enforced in the refine below so the base shape stays uniform.
      line_type: z.enum(['product', 'text']).optional(),
      description: z.string(),
      quantity: z.number(),
      unit: z.string(),
      unit_price: z.number(),
      // Rabatt i procent per rad (⋮ menu). null = no discount.
      discount_percent: z
        .number()
        .min(0, t('validation_discount_range'))
        .max(100, t('validation_discount_range'))
        .nullable()
        .optional(),
      // The invoice prints the row's description and amount only (⋮ menu);
      // the row keeps quantity 1 and no discount while it is on.
      amount_only: z.boolean().optional(),
      // Over 25 only under a VAT registration in another country (Hungary's 27).
      vat_rate: z.number().min(0).max(100),
      // Article linkage (artikelregister). Optional: free-text lines omit them.
      article_id: z.string().nullable().optional(),
      // Kundorder line link: an invoice created from a sales order carries it
      // per item; the draft editor replaces items wholesale on save, so the
      // field must round-trip or the order line becomes re-invoiceable.
      sales_order_item_id: z.string().nullable().optional(),
      revenue_account: z
        .string()
        .refine(isInvoiceLinePostingAccount, t('posting_account_invalid'))
        .nullable()
        .optional(),
      // Skattereduktion per line (ROT, RUT, grön teknik). Optional: null means
      // "no deduction".
      deduction_type: z.enum(DEDUCTION_TYPES).nullable().optional(),
      labor_hours: z.number().nonnegative().nullable().optional(),
      work_type: z.string().nullable().optional(),
      housing_designation: z.string().nullable().optional(),
      apartment_number: z.string().nullable().optional(),
      brf_org_number: z.string().nullable().optional(),
      // Periodisering (förutbetald intäkt). Active when balance account is
      // non-null; both period dates are then required (refine below).
      accrual_period_start: z.string().nullable().optional(),
      accrual_period_end: z.string().nullable().optional(),
      accrual_balance_account: z.string().nullable().optional(),
      // Per-item dimensions bag ({sie_dim_no: code}, dimensions PR7). Stored
      // as-is; the server merges it over the invoice's default_dimensions on
      // the item's revenue line at booking time.
      dimensions: z.record(z.string(), z.string()).nullable().optional(),
    }).superRefine((item, ctx) => {
      if (item.accrual_balance_account != null) {
        const start = item.accrual_period_start
        const end = item.accrual_period_end
        let invalid = !start || !end || end < start
        if (!invalid) {
          try {
            // Throws on a malformed date; any whole month is a valid span.
            countCalendarMonths(start as string, end as string)
          } catch {
            invalid = true
          }
        }
        if (invalid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['accrual_period_end'],
            message: ta('validation_period'),
          })
        }
      }
      // ROT/RUT claim completeness, mirrored from CreateInvoiceItemSchema:
      // arbetstyp + arbetstimmar are what the Skatteverket claim needs, and
      // creation is the last moment the line is editable.
      if (item.deduction_type === 'gron_teknik' && rotRutCompletenessAppliesRef.current && item.line_type !== 'text') {
        // Grön teknik: the installation type decides the rate and is required
        // on every flagged row. Hours are checked per installation type on
        // the form (a material row may leave them empty), see below.
        if (!gronTeknikWorkType(item.work_type)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['work_type'], message: t('deduction_gron_teknik_work_type_required') })
        }
      } else if (item.deduction_type && rotRutCompletenessAppliesRef.current && item.line_type !== 'text') {
        const workType = item.work_type?.trim() || null
        if (!workType) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['work_type'], message: t('deduction_work_type_required') })
        } else if (deductionTypeForWorkType(workType) !== item.deduction_type) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['work_type'], message: t('deduction_work_type_mismatch') })
        }
        const isSchablon = workType != null && SCHABLON_WORK_TYPES.includes(workType)
        if (!isSchablon && !(typeof item.labor_hours === 'number' && item.labor_hours > 0)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['labor_hours'], message: t('deduction_hours_required') })
        }
      }
      if (item.line_type === 'text') return
      if (item.description.trim().length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['description'], message: t('validation_description_required') })
      }
      // Zero and negative quantities are allowed, except on a skattereduktion
      // row or (negative) a sales order row: lib/invoices/line-quantity.ts.
      const quantityIssue = lineQuantityIssue(item)
      if (quantityIssue) {
        const message =
          quantityIssue === 'deduction_needs_positive'
            ? t('validation_quantity_deduction')
            : quantityIssue === 'negative_on_order_line'
              ? t('validation_quantity_order_line')
              : t('validation_quantity_number')
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['quantity'], message })
      }
      if (item.unit.trim().length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['unit'], message: t('validation_unit_required') })
      }
      // Negative unit prices are allowed: discount lines (e.g. "Rabatt -100")
      // are a valid way to reduce an invoice total. The backend schema accepts
      // them too (see lib/api/schemas.ts CreateInvoiceItemSchema). An empty
      // price field is still rejected by the base `unit_price: z.number()` type
      // (NaN), so we only need to allow the sign here.
    })
    return z.object({
      customer_id: z.string().min(1, t('validation_customer_required')),
      invoice_date: z.string().min(1, t('validation_invoice_date_required')),
      due_date: z.string().min(1, t('validation_due_date_required')),
      // Quotes only: the expiry date ("Giltig till"). due_date mirrors it on
      // the wire (the column is NOT NULL); required for quotes via the
      // superRefine below so the error lands under the visible field.
      valid_until: z.string().optional(),
      delivery_date: z.string().optional(),
      currency: z.enum(CURRENCIES),
      // Bank account the customer pays to; '' = the company default per currency.
      payment_cash_account_id: z.string().optional(),
      // This invoice's own QR code (Betalning och utseende, "Bara den här");
      // null = the company's invoice_qr_mode.
      qr_mode: z.enum(INVOICE_QR_MODES).nullable().optional(),
      // The look it prints in; null = the standard one.
      invoice_design_id: z.string().nullable().optional(),
      document_type: z.enum(['invoice', 'proforma', 'delivery_note', 'quote']),
      your_reference: z.string().optional(),
      our_reference: z.string().optional(),
      invoice_marking: z.string().optional(),
      // Leveransadress (crm#1547): sent as the fields are; the server reads
      // '' as not set and an address with nothing in it as none.
      delivery_address: z
        .object({
          name: z.string(),
          address_line1: z.string(),
          address_line2: z.string(),
          postal_code: z.string(),
          city: z.string(),
          country: z.string(),
        })
        .optional(),
      notes: z.string().optional(),
      // Optional online payment link (pasted from e.g. the Stripe dashboard).
      // https-only: mirrors the server-side CreateInvoiceSchema gate.
      payment_link_url: z
        .string()
        .optional()
        .refine(
          (v) => {
            if (!v || !v.trim()) return true
            try {
              return new URL(v).protocol === 'https:'
            } catch {
              // not a URL: refused like any link that is not https
              return false
            }
          },
          { message: t('validation_payment_link_https') },
        ),
      // Opt-out for the automatic Stripe payment link on send (only rendered
      // when the company has an active Stripe connection).
      payment_link_auto: z.boolean().optional(),
      // Self-billing received (mottagen självfaktura). Present in the form for
      // both modes; required only in self_billed mode: enforced in submitSelfBilled.
      external_invoice_number: z.string().optional(),
      self_billing_agreement_ref: z.string().optional(),
      received_date: z.string().optional(),
      // Invoice-level ROT/RUT claim info. Personnummer is plaintext on
      // the wire; the API encrypts it before storage. The API additionally
      // accepts the bostadsrätt pair (deduction_apartment_number +
      // deduction_brf_org_number): no editor UI for it yet, rot i
      // bostadsrätt data enters via API/MCP until the payout-file UI ships.
      deduction_personnummer: z.string().optional(),
      // The buyers who share the deduction (DeductionBuyersFields), in place
      // of the one number above. Empty for the usual single buyer.
      deduction_buyers: z
        .array(z.object({ id: z.string().optional(), name: z.string(), personnummer: z.string(), share: z.string() }))
        .optional(),
      // The ROT or RUT to deduct when it is less than the rows give, as
      // typed. Empty is the full deduction. Judged by ownDeductionIssue.
      deduction_amount: z.string().optional(),
      deduction_housing_designation: z.string().optional(),
      items: z.array(itemSchema).min(1, t('validation_min_one_row')),
    }).superRefine((data, ctx) => {
      if (data.document_type === 'quote' && !data.valid_until) {
        ctx.addIssue({
          code: 'custom',
          path: ['valid_until'],
          message: t('validation_valid_until_required'),
        })
      }
      // A periodisering period lying only in the invoice month moves nothing
      // (the API refuses it); the row refine cannot see the invoice date.
      if (data.invoice_date) {
        // Same rows the row refine treats as periodiserade (an open strip).
        for (const index of invoiceMonthOnlyAccrualRows(
          data.invoice_date,
          data.items.map((item) => (item.accrual_balance_account != null ? item : {})),
        )) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', index, 'accrual_period_end'],
            message: ta('invoice_month_only'),
          })
        }
      }
      // Grön teknik rules that span rows, from the same helper the API
      // validates with: hours on at least one row per installation type, and
      // no grön teknik next to ROT/RUT. The per-row checks run on the item.
      if (rotRutCompletenessAppliesRef.current) {
        for (const issue of deductionLineIssues(data.items)) {
          if (issue.code === 'gronTeknikHoursMissing') {
            ctx.addIssue({
              code: 'custom',
              path: ['items', issue.index, 'labor_hours'],
              message: t('deduction_gron_teknik_hours_required'),
            })
          } else if (issue.code === 'gronTeknikMixed') {
            ctx.addIssue({
              code: 'custom',
              path: ['items', issue.index, 'deduction_type'],
              message: t('deduction_gron_teknik_mixed'),
            })
          }
        }
      }
    })
  }, [t, ta])

  type FormData = z.infer<typeof schema>

  // Reference data from the session cache (lib/reference-data): customers,
  // articles, posting accounts and company settings are read from SWR
  // instead of four fetches per mount, so a cached editor renders every
  // field populated on the first paint and reopening the dialog costs no
  // requests. Customers come through /api/customers, which masks the
  // personnummer column; nothing here rendered it.
  // Archived customers (v1 API soft-delete) are not offered in the picker
  // (/api/customers filters archived_at IS NULL). An existing draft or copied
  // invoice may still point at one (archiving only refuses when open invoices
  // exist, drafts do not count), so useCustomers keeps that one in the list,
  // or the select would render blank.
  const keepCustomerId = initial?.customer_id ?? copyInitial?.customer_id ?? null
  const {
    customers,
    isLoading: customersLoading,
    error: customersError,
    refresh: refreshCustomers,
  } = useCustomers({ keepId: keepCustomerId })
  const {
    settings: companySettings,
    updateSettings: patchCompanySettings,
    refetch: refetchCompanySettings,
  } = useCompanySettings()
  const { periods: fiscalPeriods } = useFiscalPeriods()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isSavingDraft, setIsSavingDraft] = useState(false)
  // A top-bar action that is refused (Spara utkast, Skapa, Markera som betald,
  // Registrera) says why in a red line under the editor's top bar.
  const headerFailure = useHeaderFailure()
  // A draft is read with its customer, so the customer's lines stand there from
  // the first paint and the form under them does not move when the list comes.
  const initialCustomer = initial?.customer ?? null
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(initialCustomer)
  // Omvänd betalningsskyldighet for construction services (crm#1007): a
  // statement about this invoice, ticked by hand, never derived from the
  // customer. A draft that states it, or a copy of one, starts ticked.
  // Under a VAT registration in another country the same word is a sale there.
  const storedRegistration = Boolean(initial?.vat_registration_id)
  const storedDomesticReverseCharge =
    initial?.vat_treatment_override === 'reverse_charge_domestic' && !storedRegistration
  // A räntefaktura draft: its treatment and its lines are the server's
  // (outside_scope, 8313), so the rules, the rates and the preview read it.
  const storedOutsideScope = initial?.vat_treatment_override === 'outside_scope'
  const [domesticReverseCharge, setDomesticReverseCharge] = useState<boolean>(
    storedDomesticReverseCharge ||
      (copyInitial?.vat_statement?.vat_treatment === 'reverse_charge_domestic' &&
        !copyInitial.vat_statement.vat_registration_id),
  )
  // A copy's source, or the draft itself, may state its VAT beyond the
  // customer's card (goods sold abroad, or Swedish VAT on purpose). The same
  // customer keeps it; for another one the person says where the goods go
  // (lib/invoices/copy-invoice.ts).
  const carriedVatSource =
    copyInitial ?? (initial ? { customer_id: initial.customer_id, vat_statement: statedInvoiceVat(initial) } : null)
  const [goodsDestination, setGoodsDestination] = useState<GoodsDestinationChoice | null>(null)
  // The VAT registration in another country the invoice is made under, and the
  // kind of sale (lib/invoices/editor/registration-choice.ts). Null: the
  // Swedish number. A draft or a copy made under one opens on its own.
  const [openedRegistration] = useState<RegistrationChoice | null>(() =>
    carriedVatSource ? registrationChoiceOf(carriedVatSource) : null,
  )
  const [registrationChoice, setRegistrationChoice] = useState<RegistrationChoice | null>(openedRegistration)
  // Its rate plan for a customer, as of the last render; null under the
  // Swedish number. Read by the customer sync effect, like the refs below.
  const registrationPlanRef = useRef<(customer: Customer) => LineVatRatePlan | null>(() => null)
  // The currency a picked registration put on the form by itself, and the one
  // it took the place of: not a currency somebody chose.
  const registrationCurrencyRef = useRef<{ set: Currency; replaced: Currency } | null>(null)
  // The pair a customer's invoice states, as of the last render: read by the
  // customer sync effect, like the ref below.
  const carriedVatPairRef = useRef<(customerId: string) => InvoiceVatOverride | null>(() => null)
  // The tick where it can apply (VAT-registered seller, a document that
  // carries VAT, not a received självfaktura), as of the last render: the
  // customer sync effect reads it without re-running on every toggle.
  const domesticReverseChargeArmedRef = useRef(false)
  const [isSavingBuyerVatNumber, setIsSavingBuyerVatNumber] = useState(false)
  // The confirm dialog's intent (a send on a channel, or create without
  // sending), opened from the top bar, its caret menu or Cmd/Ctrl+Enter.
  const [confirmIntent, setConfirmIntent] = useState<ConfirmIntent | null>(null)
  // A create or send that failed with nothing saved says so in the confirm's footer (DialogFailure).
  const [confirmFailure, setConfirmFailure] = useDialogFailure(confirmIntent !== null)
  // An intent on its way to the confirm, with the document it was pressed for:
  // it waits for the bank-details setup, the first-invoice logo prompt or the
  // number preview, and the invoice can change meanwhile.
  const queuedIntentRef = useRef<{ intent: ConfirmIntent; document: string | null } | null>(null)
  // The document as it is now, null while its VAT is not settled. A ref: a send
  // that resumes after a request runs in the render the request started in.
  const documentNowRef = useRef<() => string | null>(() => null)
  // A step in front of the confirm is done and the send that waited goes on.
  const [isResuming, setIsResuming] = useState(false)
  // Its answers come after the page is left too: nothing is left to go on with.
  useEffect(
    () => () => {
      queuedIntentRef.current = null
    },
    [],
  )
  const [logoPromptDone, setLogoPromptDone] = useState(false)
  // Explicit confirm for Swedish VAT to an EU customer whose reverse charge
  // is blocked (#2749). Reset every time the confirm dialog closes.
  const [swedishVatAcknowledged, setSwedishVatAcknowledged] = useState(false)
  // Kontantfaktura confirm (crm#1281): the 19xx account the customer paid to
  // ('' = the default for this invoice) and whether the receipt is mailed.
  const [paidAccountChoice, setPaidAccountChoice] = useState('')
  const [paidEmailReceipt, setPaidEmailReceipt] = useState(true)
  // The channel the user picked in the caret menu; null = the default
  // (lib/invoices/editor/channel.ts).
  const [channelChoice, setChannelChoice] = useState<EditorChannel | null>(null)
  // The Mejl tab: this document's own subject and message, saved with it
  // (null = the company's or the stock texts), and this send's extra copies.
  const openedEmailText = invoiceEmailTextOf(initial)
  const [emailOverride, setEmailOverride] = useState<EmailTextOverride | null>(openedEmailText)
  const emailTextChanged =
    emailOverride?.subject !== openedEmailText?.subject || emailOverride?.body !== openedEmailText?.body
  // Named only when it changed: a save that leaves the text alone writes none.
  const emailTextToSave = emailTextChanged ? emailOverride : undefined
  const [extraCcText, setExtraCcText] = useState('')
  // Bilagor picked in the confirm before the document exists (#79): already
  // in the archive, linked by the send once the document is saved. Held
  // here so closing and reopening the confirm keeps them.
  const [stagedAttachments, setStagedAttachments] = useState<InvoiceAttachmentFile[]>([])
  // Bumped when something the PDF prints changed outside the form (a logo
  // upload, new bank details): re-renders the preview.
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0)
  const [, setDefaultNotes] = useState<string | null>(null)
  const [isCreateCustomerOpen, setIsCreateCustomerOpen] = useState(false)
  // Name typed into the picker when the user chose "Skapa kund" from its
  // no-match state; '' when opened from the link below the picker.
  const [createCustomerPrefill, setCreateCustomerPrefill] = useState('')
  const [isCreatingCustomer, setIsCreatingCustomer] = useState(false)
  // "Redigera kund": the picked customer's card, edited without leaving the invoice.
  const [isEditCustomerOpen, setIsEditCustomerOpen] = useState(false)
  // The inline "Lägg till betalningsuppgifter" form in the Betalning section.
  const [addingPayee, setAddingPayee] = useState(false)
  // A foreign-currency invoice's account being chosen (chooseForeignPayee).
  const [choosingForeignPayee, setChoosingForeignPayee] = useState(false)
  // "Betalning och utseende": the panel that replaces the form column, and
  // its scope (company defaults or this invoice only).
  const [paymentPanelOpen, setPaymentPanelOpen] = useState(false)
  const [paymentPanelScope, setPaymentPanelScope] = useState<PaymentPanelScope>('all')
  const [accountingMethod, setAccountingMethod] = useState<'accrual' | 'cash'>('accrual')
  // Öresavrundning: Att betala and the issue verifikat. In edit mode the draft's stored flag wins;
  // otherwise it defaults to the company-wide setting (loaded below).
  const [oreRounding, setOreRounding] = useState<boolean>(
    typeof initialOreRounding === 'boolean' ? initialOreRounding : true,
  )
  const [vatRegistered, setVatRegistered] = useState<boolean>(companySettings?.vat_registered ?? true)
  // What the register said about moms at the company's last lookup, read only
  // for a company whose setting says it is not VAT-registered, so the status
  // line can say when the two disagree. The stored snapshot only: no registry call.
  const [registryVat, setRegistryVat] = useState<boolean | null>(null)
  const [numberPreview, setNumberPreview] = useState<string | null>(null)
  // Set when the series already has a higher number (an import): the confirm
  // continues the series on this number instead.
  const [seriesContinuation, setSeriesContinuation] = useState<SeriesContinuation | null>(null)
  // Counts up when the number has to be read again.
  const [numberReads, setNumberReads] = useState(0)
  // Counts the numbers that the confirm has read: an answer the page still waits for is older.
  const confirmReadsRef = useRef(0)
  const [isContinuingSeries, setIsContinuingSeries] = useState(false)
  const [logoUrl, setLogoUrl] = useState<string | null>(null)
  // Artikelregister: active articles for the line picker + which line is mid quick-create.
  const { articles: articleRows } = useArticles()
  // Numeric-aware order by article number ('2' before '10', unnumbered last):
  // the picker should follow the user's own numbering, not the alphabet.
  const articles = useMemo(() => sortArticles(articleRows as ArticleOption[]), [articleRows])
  // Read by the customer-switch effect without making it re-run (and re-fill
  // the due date) every time the article list refreshes.
  const articlesRef = useRef<ArticleOption[]>(articles)
  useEffect(() => {
    articlesRef.current = articles
  }, [articles])
  // A line's article type (vara or tjänst) for the rate plans; an article the
  // list does not hold counts as goods (lineArticleType).
  const articleTypeOf = (articleId: string | null | undefined) => lineArticleType(articleId, articlesRef.current)
  // The lines as the rate plans read them: each with its article's type beside
  // its deduction, so a snap judges goods and ROT/RUT lines on their own
  // default (lineDefaultRate).
  const withArticleTypes = <T extends { article_id?: string | null }>(items: T[] | undefined) =>
    (items ?? []).map((item) => ({ ...item, ...lineArticleFacts(item?.article_id, articlesRef.current) }))
  const [savingArticleIndex, setSavingArticleIndex] = useState<number | null>(null)
  // Active balance-sheet, revenue and interest-income accounts (PH 246) for
  // the optional per-line posting override, plus which rows show that picker.
  const { accounts: activeAccounts, isLoading: accountsLoading } = useAccounts()
  // The same cache entry with the inactive rows: 3740 switched off means the
  // issue books the exact total (oreRoundingAccountOff), as the confirm shows.
  const { accounts: allAccounts } = useAccounts(false)
  const paymentLedger = usePaymentBankLedger()
  // Without the accounts of a VAT registration in another country: a sale
  // under the Swedish number is refused on them.
  const {
    registrations: vatRegistrations,
    error: registrationsError,
    refresh: refreshRegistrations,
  } = useVatRegistrations()
  const postingAccounts = useMemo(() => {
    const registered = accountsInRegistrations(vatRegistrations)
    return activeAccounts.filter(
      ({ account_number }) => isInvoiceLinePostingAccount(account_number) && !registered.has(account_number),
    )
  }, [activeAccounts, vatRegistrations])
  const [accountOverrideRows, setAccountOverrideRows] = useState<Set<number>>(new Set())
  // Rabatt per rad: rows whose discount strip is open (⋮ menu), same
  // lifecycle as the account override above. A stored discount also opens it.
  const [discountRows, setDiscountRows] = useState<Set<number>>(new Set())
  // Dimension tagging (kostnadsställe/projekt, dimensions PR7). Affordances
  // render only when company_settings.dimensions_enabled: a UI-visibility
  // gate; a draft that already carries bags still round-trips untouched when
  // the toggle is off. defaultDims is the invoice-level default; per-item
  // overrides live on the form items and open via the row ⋮ menu (same
  // open/close bookkeeping as accountOverrideRows).
  // Read at first paint when the session already holds the settings: the
  // "Dimensioner" chip takes a row of its own in a narrow form.
  const [dimensionsEnabled, setDimensionsEnabled] = useState(companySettings?.dimensions_enabled === true)
  const [defaultDims, setDefaultDims] = useState<Record<string, string>>(
    initial?.default_dimensions ?? copyInitial?.default_dimensions ?? {},
  )
  const [dimensionOverrideRows, setDimensionOverrideRows] = useState<Set<number>>(new Set())
  // Snabbflöde shell state: the collapsible Förval panel, the per-row article
  // re-link strip (opened from the row ⋮ menu; same index-Set bookkeeping as
  // accountOverrideRows), the unified entry row's autocomplete, and the brief
  // settle wash on a freshly committed row.
  // Detaljer opened by hand (a chip click); it also opens by itself for an
  // unusual value (lib/invoices/editor/details.ts).
  const [detailsOpen, setDetailsOpen] = useState(false)
  // "+ Märkning", "+ Leveransadress" and "+ Leveransdatum": the field shows
  // once asked for.
  const [markingOpen, setMarkingOpen] = useState(false)
  const [deliveryAddressOpen, setDeliveryAddressOpen] = useState(false)
  const [deliveryOpen, setDeliveryOpen] = useState(false)
  // "+ Omvänd betalningsskyldighet": the checkbox shows once asked for, and
  // stays open after any toggle so it never vanishes under the pointer.
  const [reverseChargeOpen, setReverseChargeOpen] = useState(false)
  const [defaultDimsOpen, setDefaultDimsOpen] = useState(false)
  // Periodisering strips opened from the row menu or the row's badge.
  const [accrualRows, setAccrualRows] = useState<Set<number>>(new Set())
  // Deduction rows whose arbetstimmar still follow the quantity (unit tim):
  // a typed value stops the following. Keyed by field id, stable on reorder.
  const autoHoursRef = useRef<Set<string>>(new Set())
  const [articlePickerRows, setArticlePickerRows] = useState<Set<number>>(new Set())
  const [entryQuery, setEntryQuery] = useState('')
  const [entryOpen, setEntryOpen] = useState(false)
  const [entryActiveIdx, setEntryActiveIdx] = useState(-1)
  const [settleIndex, setSettleIndex] = useState<number | null>(null)
  // The row the ghost "st" just birthed: its unit picker mounts open, so the
  // ghost's chevron opens the list on one click instead of only landing on a
  // closed picker. Cleared once the row has mounted.
  const [unitPickerOpenRow, setUnitPickerOpenRow] = useState<number | null>(null)
  const entryInputRef = useRef<HTMLInputElement>(null)
  // The entry row and its suggestion popover share this wrapper: the blur
  // handler asks it whether focus is still inside before closing, so a tap on
  // a suggestion or ghost cell cannot lose the race (issue #2447).
  const entryRootRef = useRef<HTMLDivElement>(null)
  // Set when a keydown was swallowed as an IME composition artefact, so the
  // matching keyup (which arrives after compositionend with a real key) can
  // still act on an Android action-key press.
  const entryComposingKeyRef = useRef(false)
  const customerTriggerRef = useRef<HTMLInputElement>(null)
  const entryListId = useId()
  // True only when the user had zero invoices when this page loaded. The
  // post-create flow uses this to offer a one-shot "upload a logo?" prompt,
  // issue #520. Self-limits: once count > 0 it stays false.
  const [hadZeroInvoices, setHadZeroInvoices] = useState<boolean | null>(null)
  const [showLogoPrompt, setShowLogoPrompt] = useState(false)
  const pendingCustomerRef = useRef<Customer | null>(null)
  // In edit mode the first time we resolve the pre-filled customer we must NOT
  // re-derive due_date / forced VAT rates from it: those came from the saved
  // draft. Starts true for create (always derive), false for edit (skip once).
  const didInitialCustomerSync = useRef(!isEditMode)
  // The DEFAULT VAT rate of the customer currently selected. A customer switch
  // compares against it to tell an inherited line rate (follows the new
  // customer) from a deliberate one (left alone). Starts at the rate an empty
  // form's first line carries, before any customer is picked.
  const previousDefaultRateRef = useRef<number>(FALLBACK_VAT_RATE)
  // The same plan's two defaults per kind of line (lineDefaultRate): to a
  // customer whose services are supplied abroad, a goods or ROT/RUT line has
  // a default of its own, so a switch judges each line on its own default.
  const previousLineDefaultsRef = useRef<LineDefaults>({
    defaultRate: FALLBACK_VAT_RATE,
    nonServiceDefaultRate: FALLBACK_VAT_RATE,
  })
  // Edit and copy pre-fill the lines from an existing invoice, and the customer
  // that resolves first IS that invoice's customer: its rates are already
  // correct, so the first resolution must only RECORD the baseline, never snap.
  // A fresh form has no such baseline, so there the first pick does snap.
  const didSeedVatSnapBaseline = useRef(!(isEditMode || isCopyMode))
  // The document language of the customer currently selected (crm#1084). A
  // customer switch moves the article lines still carrying the article's name
  // in this language to the new one. A fresh form's lines are filled in
  // Swedish until a customer is picked; edit and copy record the saved
  // invoice's language on the first resolution (didSeedVatSnapBaseline).
  const previousLanguageRef = useRef<DocumentLanguage>('sv')
  // The Er referens the editor filled in from the customer card itself
  // (lib/invoices/editor/customer-reference.ts); null once it is the user's.
  const prefilledReferenceRef = useRef<string | null>(null)
  // The same for Märkning from the card's Märkning (crm#1477).
  const prefilledMarkingRef = useRef<string | null>(null)
  // The customer the invoice last followed (förfallodatum, Er referens,
  // Märkning). A saved draft starts on its own customer, so its values stand
  // until another one is picked; a new or copied invoice starts on none.
  const followedCustomerRef = useRef<string | null>(isEditMode ? (initial?.customer_id ?? null) : null)
  // The card's payment term that förfallodatum was last filled from, null for
  // a date that no card has given.
  const filledTermsRef = useRef<number | null>(null)
  // The picked card as it stood before a save from the editor
  // (handleCustomerEdited). The customer sync effect reads it once, on the
  // refresh that save asks for, and fills the invoice again only from the card
  // fields the save changed.
  const cardBeforeEditRef = useRef<Customer | null>(null)

  // Edit mode: the claim card's property fields are restored from the first
  // line that names the property (ROT or grön teknik: stamped onto every
  // deduction line server-side at save time).
  const initialRotLine =
    initial?.items?.find((i) => i.deduction_type === 'rot' || i.deduction_type === 'gron_teknik') ?? null

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    setError,
    setFocus,
    getValues,
    formState: { errors, isDirty, dirtyFields, isSubmitting: isFormSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    // Edit mode pre-fills from the existing draft (header + every line incl.
    // line_type, article link, ROT/RUT and periodisering). The personnummer
    // can't be restored (stored encrypted): the user re-enters it if the
    // draft carries a ROT/RUT claim. Create mode keeps the original empty form.
    defaultValues: initial
      ? {
          // Null when the draft's customer was deleted (crm#263): start empty
          // so the user picks one and the required-customer message applies.
          customer_id: initial.customer_id ?? '',
          invoice_date: initial.invoice_date,
          due_date: initial.due_date,
          valid_until:
            initial.document_type === 'quote' ? initial.valid_until ?? initial.due_date : '',
          delivery_date: initial.delivery_date ?? '',
          currency: initial.currency,
          payment_cash_account_id: initial.payment_cash_account_id ?? '',
          qr_mode: initial.qr_mode ?? null,
          invoice_design_id: initial.invoice_design_id ?? null,
          document_type: (initial.document_type ?? 'invoice') as InvoiceDocumentType,
          your_reference: initial.your_reference ?? '',
          our_reference: initial.our_reference ?? '',
          invoice_marking: initial.invoice_marking ?? '',
          delivery_address: deliveryAddressFormValues(initial.delivery_address),
          notes: initial.notes ?? '',
          payment_link_url: initial.payment_link_url ?? '',
          payment_link_auto: initial.payment_link_auto ?? true,
          external_invoice_number: '',
          self_billing_agreement_ref: '',
          received_date: '',
          deduction_personnummer: '',
          deduction_buyers: buyerFormRows(initial.deduction_buyers),
          deduction_amount: ownDeductionField(initial),
          deduction_housing_designation: initialRotLine?.housing_designation ?? '',
          items: (initial.items ?? []).map((item) => ({
            line_type: (item.line_type ?? 'product') as 'product' | 'text',
            description: item.description,
            quantity: item.quantity,
            unit: item.unit,
            unit_price: item.unit_price,
            discount_percent: hasLineDiscount(item.discount_percent) ? item.discount_percent : null,
            amount_only: item.amount_only === true,
            vat_rate: item.vat_rate ?? 25,
            article_id: item.article_id ?? null,
            sales_order_item_id: item.sales_order_item_id ?? null,
            revenue_account: item.revenue_account ?? null,
            deduction_type: item.deduction_type ?? null,
            labor_hours: item.labor_hours ?? null,
            work_type: item.work_type ?? null,
            housing_designation: item.housing_designation ?? null,
            apartment_number: item.apartment_number ?? null,
            brf_org_number: item.brf_org_number ?? null,
            accrual_period_start: item.accrual_period_start ?? null,
            accrual_period_end: item.accrual_period_end ?? null,
            accrual_balance_account: item.accrual_balance_account ?? null,
            dimensions: hasDimensionValues(item.dimensions) ? item.dimensions ?? null : null,
          })),
        }
      : copyInitial
        ? {
            customer_id: copyInitial.customer_id,
            invoice_date: '',
            due_date: '',
            valid_until: '',
            delivery_date: '',
            currency: copyInitial.currency,
            payment_cash_account_id: copyInitial.payment_cash_account_id ?? '',
            qr_mode: null,
            invoice_design_id: copyInitial.invoice_design_id,
            document_type: 'invoice' as InvoiceDocumentType,
            your_reference: '',
            our_reference: copyInitial.our_reference,
            invoice_marking: '',
            delivery_address: { ...EMPTY_DELIVERY_ADDRESS_FORM },
            notes: copyInitial.notes,
            payment_link_url: '',
            payment_link_auto: true,
            external_invoice_number: '',
            self_billing_agreement_ref: '',
            received_date: '',
            deduction_personnummer: '',
            deduction_buyers: copyInitial.deduction_buyers,
            // How much the buyer had left was true of the source's year.
            deduction_amount: '',
            deduction_housing_designation: '',
            items: copyInitial.items,
          }
      : {
          customer_id: '',
          invoice_date: '',
          due_date: '',
          valid_until: '',
          currency: fromInbox?.values.currency ?? 'SEK',
          payment_cash_account_id: '',
          qr_mode: null,
          invoice_design_id: null,
          document_type: createDocumentType,
          delivery_address: { ...EMPTY_DELIVERY_ADDRESS_FORM },
          payment_link_url: '',
          payment_link_auto: true,
          external_invoice_number: fromInbox?.values.external_invoice_number ?? '',
          self_billing_agreement_ref: '',
          received_date: '',
          // The unified entry row (tfoot input) is how lines are born: a fresh
          // form starts with zero committed rows and the schema's min(1) plus
          // the next-step line ask for the first one. A självfaktura from the
          // Inkorg starts with the rows its reading gives, one per moms sats.
          items: fromInbox ? fromInbox.values.rows.map(selfBilledReadingFormItem) : [],
        },
  })

  // The goods' destination, the VAT registration and the email text are kept
  // beside the form, so their answers count too.
  useUnsavedChanges(
    isDirty || goodsDestination !== null || registrationChoice !== openedRegistration || emailTextChanged,
  )

  // setValue for what the app changes by itself: a send that waits goes on with
  // it. A document that a person has changed meanwhile still takes a new press.
  const adaptValue = useCallback<typeof setValue>(
    (name, value, options) => {
      const queued = queuedIntentRef.current
      const asPressed = queued !== null && queued.document === documentNowRef.current()
      setValue(name, value, options)
      if (asPressed) queued.document = documentNowRef.current()
    },
    [setValue],
  )

  // Set date defaults on client only to avoid hydration mismatch. Skipped when
  // editing: the draft's own dates are already loaded into the form.
  // A självfaktura from the Inkorg opens on the dates read off the document
  // and the day it came in; what the reading lacks gets the usual default.
  useEffect(() => {
    if (isEditMode) return
    const today = todayIsoStockholm()
    const read = inboxReadingRef.current
    const invoiceDate = read?.invoice_date ?? today
    setValue('invoice_date', invoiceDate)
    setValue('received_date', read?.received_date ?? today)
    setValue('due_date', read?.due_date ?? invoiceDueDate(invoiceDate, DEFAULT_PAYMENT_TERM_DAYS))
    setValue('valid_until', addDaysIso(today, 30))
  }, [])

  const { fields, append, remove, move } = useFieldArray({
    control,
    name: 'items',
  })

  // Drag-to-reorder (grip handle left of each row). Motion hands back
  // the fully reordered array; we translate the single displacement into a
  // react-hook-form move() so the registered inputs follow. The persisted
  // sort_order is the array index at create time, so reordering here is all
  // that's needed: no extra payload.
  const handleItemsReorder = (newOrder: typeof fields) => {
    const movedAt = newOrder.findIndex((f, i) => f.id !== fields[i]?.id)
    if (movedAt === -1) return
    const from = fields.findIndex((f) => f.id === newOrder[movedAt].id)
    if (from !== -1 && from !== movedAt) move(from, movedAt)
  }

  const watchItems = watch('items')
  const watchCurrency = watch('currency')
  const watchPayeeAccount = watch('payment_cash_account_id')
  const watchDesignId = watch('invoice_design_id')
  const offeredDesigns = useOfferedInvoiceDesigns(watchDesignId)
  // The company's bank accounts that may be printed as payee, and the default
  // per currency. Loaded once; the select only renders when there is a real
  // choice (two or more usable accounts for the invoice currency).
  const [payeeState, setPayeeState] = useState<{ accounts: CashAccount[]; defaults: InvoicePayeeDefault[] } | null>(null)
  useEffect(() => {
    if (isInvoicer) return
    let cancelled = false
    fetch('/api/cash-accounts/payee-defaults')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.data) setPayeeState(json.data)
      })
      .catch(() => {
        // Best-effort: without the list the invoice simply uses the default.
      })
    return () => {
      cancelled = true
    }
  }, [isInvoicer])
  // Kontantfaktura (crm#2323, crm#2324): the store payment-method accounts it
  // may also be paid to, and the account the webshop order this draft was
  // made from books its payment method to (the confirm's default). Read
  // once; a failed read offers 19xx and 1686 only, the rule without them.
  const paidAtIssueInvoiceId = isEditMode ? initial?.id ?? null : null
  const [paidAtIssueAccounts, setPaidAtIssueAccounts] = useState<{
    provider_accounts: string[]
    order_account: string | null
  } | null>(null)
  useEffect(() => {
    if (isInvoicer) return
    let cancelled = false
    const query = paidAtIssueInvoiceId ? `?invoice_id=${encodeURIComponent(paidAtIssueInvoiceId)}` : ''
    fetch(`/api/invoices/paid-at-issue-accounts${query}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (cancelled) return
        setPaidAtIssueAccounts(json?.data ?? { provider_accounts: [], order_account: null })
      })
      .catch(() => {
        if (!cancelled) setPaidAtIssueAccounts({ provider_accounts: [], order_account: null })
      })
    return () => {
      cancelled = true
    }
  }, [isInvoicer, paidAtIssueInvoiceId])
  // The digital mailboxes this company sends through (Kivra, Billo), read
  // once: the caret menu offers one only where its send can go. A failed
  // read offers none; email stays the channel.
  const [mailboxProviders, setMailboxProviders] = useState<MailboxChannel[]>([])
  useEffect(() => {
    if (isInvoicer) return
    let cancelled = false
    void fetchActiveSendingProviders().then((providers) => {
      if (!cancelled) setMailboxProviders(providers)
    })
    return () => {
      cancelled = true
    }
  }, [isInvoicer])
  // Whether the company sends e-fakturor (Peppol access and a transport),
  // read once: the caret menu lists Peppol only then. A failed read lists
  // none, as before.
  const [peppolSending, setPeppolSending] = useState<PeppolSending | null>(null)
  useEffect(() => {
    if (isInvoicer) return
    let cancelled = false
    void fetchPeppolSending().then((sending) => {
      if (!cancelled) setPeppolSending(sending)
    })
    return () => {
      cancelled = true
    }
  }, [isInvoicer])
  const payeeOptions = useMemo(
    () => (payeeState ? payeeState.accounts.filter((a) => isUsableInvoicePayee(a, watchCurrency as Currency)) : []),
    [payeeState, watchCurrency],
  )
  const defaultPayee = useMemo(() => {
    const id = payeeState?.defaults.find((d) => d.currency === watchCurrency)?.cash_account_id
    return id ? payeeState?.accounts.find((a) => a.id === id) ?? null : null
  }, [payeeState, watchCurrency])
  // A currency change can make the chosen account unusable (no IBAN for
  // EUR): fall back to the default rather than submit an invalid choice.
  // A person chose it and the confirm does not name it: a send that waits
  // takes a new press, and one that is confirmed is refused by the server.
  useEffect(() => {
    if (!payeeState || !watchPayeeAccount || confirmIntent) return
    if (!payeeOptions.some((a) => a.id === watchPayeeAccount)) {
      setValue('payment_cash_account_id', '', { shouldDirty: true })
    }
  }, [payeeState, payeeOptions, watchPayeeAccount, confirmIntent, setValue])
  const watchCustomerId = watch('customer_id')
  const watchDocumentType = watch('document_type') as InvoiceDocumentType
  // An offert belongs under Offerter in the sidebar, whatever the URL says;
  // every other type stays under Kundfakturor (the URL's row).
  useClaimNavRow(pathname, watchDocumentType === 'quote' ? '/quotes' : null)
  // Subscribed at render level so the Förval chip line and the next-step line
  // stay live while the settings panel is collapsed.
  const watchInvoiceDate = watch('invoice_date')
  const watchDueDate = watch('due_date')
  const watchValidUntil = watch('valid_until')
  const watchReceivedDate = watch('received_date')
  const watchDeliveryDate = watch('delivery_date')
  const watchPaymentLinkUrl = watch('payment_link_url')
  const watchPaymentLinkAuto = watch('payment_link_auto')
  const watchPersonnummer = watch('deduction_personnummer')
  const buyerRows = watch('deduction_buyers') ?? []
  const watchOwnDeduction = watch('deduction_amount')
  const watchHousingDesignation = watch('deduction_housing_designation')
  const watchExternalNumber = watch('external_invoice_number')

  // Förfallodatum follows fakturadatum on the current payment term. The term
  // itself is read back off the date pair on screen (customer default, loaded
  // draft, or a due date the user picked by hand), so moving the invoice date
  // to the end of the month keeps "30 dagar" instead of stranding the due date
  // where it was and making the user count days. See planDueDateSync.
  const dueDateSyncRef = useRef<{ previousInvoiceDate: string | null; terms: number }>({
    previousInvoiceDate: null,
    terms: DEFAULT_PAYMENT_TERM_DAYS,
  })
  useEffect(() => {
    const plan = planDueDateSync({
      invoiceDate: watchInvoiceDate ?? '',
      dueDate: watchDueDate ?? '',
      previousInvoiceDate: dueDateSyncRef.current.previousInvoiceDate,
      terms: dueDateSyncRef.current.terms,
    })
    dueDateSyncRef.current = {
      previousInvoiceDate: plan.previousInvoiceDate,
      terms: plan.terms,
    }
    if (plan.dueDate && plan.dueDate !== watchDueDate) {
      setValue('due_date', plan.dueDate, { shouldDirty: true, shouldValidate: true })
    }
  }, [watchInvoiceDate, watchDueDate, setValue])

  // After customers state updates with the new customer, select it
  useEffect(() => {
    const pending = pendingCustomerRef.current
    if (pending && customers.some((c) => c.id === pending.id)) {
      setValue('customer_id', pending.id, { shouldValidate: true, shouldDirty: true })
      setSelectedCustomer(pending)
      pendingCustomerRef.current = null
    }
  }, [customers, setValue])

  // The customer the editor was opened for (?customer=, a customer card's Ny
  // faktura), chosen the same way once the company's own customer list holds
  // it: into customer_id as a pick by hand puts it, so the customer effect
  // below applies the card's terms, moms, language and references. A
  // customer already in the field wins, and an id the list never holds (not
  // this company's, an archived card) selects nothing. A självfaktura from
  // the Inkorg opens the same way for the customer its reading names, or for
  // the only one the company has had självfakturor from.
  const initialCustomerRef = useRef(
    !isEditMode && !isCopyMode && !props.initialSelfBilled ? (props.initialCustomerId ?? null) : null,
  )
  const inboxCustomer = useMemo(
    () => (fromInbox ? customerForSelfBilled(customers, fromInbox) : null),
    [customers, fromInbox],
  )
  const inboxCustomerSettledRef = useRef(false)
  // The only one so far, while nobody has changed it: a list read again can
  // hold the customer the document names, who goes first.
  const onlyCustomerRef = useRef('')
  useEffect(() => {
    const wanted = initialCustomerRef.current ?? (inboxCustomerSettledRef.current ? null : inboxCustomer?.card.id)
    if (!wanted) return
    if ((getValues('customer_id') || '') !== onlyCustomerRef.current) {
      initialCustomerRef.current = null
      inboxCustomerSettledRef.current = true
      return
    }
    if (!customers.some((c) => c.id === wanted)) return
    initialCustomerRef.current = null
    if (inboxCustomer?.from === 'history') onlyCustomerRef.current = wanted
    else inboxCustomerSettledRef.current = true
    setValue('customer_id', wanted)
  }, [customers, getValues, inboxCustomer, setValue])

  // The currency an article pick gave the invoice, which nobody chose: a later
  // pick may change it while no other line has a price. One a person chose
  // stays, also when it is the currency the form opened with (not dirty then),
  // and so does the one a saved, copied or read invoice came with.
  const articleCurrencyRef = useRef<string | null>(null)
  const currencyChosenRef = useRef(Boolean(initial ?? copyInitial ?? fromInbox))
  // Where each row's price comes from, by its field id like autoHoursRef:
  // decides what a change of currency does to it.
  const priceOriginsRef = useRef<Map<string, LinePriceOrigin> | null>(null)
  if (priceOriginsRef.current === null) {
    priceOriginsRef.current = new Map(fields.map((row) => [row.id, savedPriceOrigin(row, watchCurrency)]))
  }

  // Apply a chosen article's defaults onto a line. Selecting "none" detaches the
  // article link (and its account override) but keeps the typed text/price so the
  // row becomes an editable free-text line.
  function applyArticle(index: number, articleId: string) {
    if (articleId === 'none') {
      setValue(`items.${index}.article_id`, null, { shouldDirty: true })
      setValue(`items.${index}.revenue_account`, null, { shouldDirty: true })
      return
    }
    const a = articles.find((x) => x.id === articleId)
    if (!a) return
    // The line as it was before this pick, for the rate below. Copied out:
    // getValues hands back the live row, which the setValue calls below
    // change.
    const current = getValues(`items.${index}`)
    const before = {
      article_type: articleTypeOf(current?.article_id),
      deduction_type: current?.deduction_type ?? null,
      vat_rate: current?.vat_rate ?? null,
    }
    setValue(`items.${index}.article_id`, a.id, { shouldDirty: true })
    // The English benämning on an invoice to an English-language customer.
    setValue(`items.${index}.description`, articleLineName(a, documentLanguageOf(selectedCustomer)), {
      shouldValidate: true,
      shouldDirty: true,
    })
    if (a.unit) setValue(`items.${index}.unit`, a.unit, { shouldDirty: true })
    // The article's price, and its currency when the invoice can take it: an
    // in-progress invoice's currency never flips on a later pick, which would
    // relabel its amounts with no FX conversion (ML 17 kap).
    const articlePrice = articleLinePrice(a, {
      price: current?.unit_price,
      currency: getValues('currency'),
      currencyChosen:
        currencyChosenRef.current ||
        (Boolean(dirtyFields.currency) && getValues('currency') !== articleCurrencyRef.current),
      otherLines: (watchItems ?? []).filter((_, i) => i !== index),
    })
    if (articlePrice.kind === 'price') {
      if (articlePrice.currency !== getValues('currency')) {
        changeCurrency(articlePrice.currency as Currency)
        articleCurrencyRef.current = articlePrice.currency
      }
      setValue(`items.${index}.unit_price`, articlePrice.price, { shouldValidate: true, shouldDirty: true })
    } else if (articlePrice.kind === 'other_currency') {
      // Empty, which the schema refuses until a price is typed.
      setValue(`items.${index}.unit_price`, Number.NaN, { shouldDirty: true })
    }
    // A price typed including VAT is no longer the row's. Said here: an
    // article at the very à-pris it gave leaves no difference to see.
    if (articlePrice.kind !== 'keep') {
      emptyInclVatPrice(fields[index]?.id)
      priceOriginsRef.current?.delete(fields[index]?.id)
    }
    // Only adopt the article's VAT rate when it belongs to the customer's
    // DEFAULT set, never to the wider permitted set. An article's stored rate is
    // its domestic rate; nothing on it says the supply is one of the ML 6 kap.
    // ones taxed where performed. Adopting 25% because the article says 25%
    // would silently put Swedish VAT on a reverse-charge invoice, so a foreign
    // business customer (single locked 0% default) keeps the line's rate and the
    // user picks 12%/6% explicitly when it really is a hotel night or a ticket.
    // To a customer whose services are supplied abroad (ML 6 kap. 58-59 §§)
    // a goods article or a ROT/RUT article is not such a service: its line
    // follows the domestic plan (resolveLineVatRatesFor), so it adopts its
    // own rate instead of keeping the services' 0 %.
    // A line still on the default of what it was (a goods line on 25 %, a
    // service line on the services' 0 %) moves to the default of what it
    // becomes; a rate the user chose stays (rateForArticlePick).
    const articleDeduction =
      isInvoiceDoc && (!selectedCustomer || deductionsAvailable) ? articleDeductionPrefill(a).deductionType : null
    // Under a VAT registration in another country the article's rate is no
    // rate of the sale: the line keeps its own (registrationVatRatePlan).
    const pickedRate = registrationVat
      ? null
      : rateForArticlePick({
          customer: selectedCustomer,
          override: vatPlanOverride,
          before,
          article: { article_type: a.type ?? null, deduction_type: articleDeduction, vat_rate: a.vat_rate },
        })
    if (pickedRate !== null) {
      setValue(`items.${index}.vat_rate`, pickedRate, { shouldValidate: true, shouldDirty: true })
    }
    // The account override rides along regardless of rate; the engine ignores it
    // for reverse-charge/export and validates it against the chart of accounts.
    setValue(`items.${index}.revenue_account`, a.revenue_account ?? null, { shouldDirty: true })
    // A vara prints its quantity (lib/invoices/amount-only-line.ts): a row
    // marked amount only becomes an ordinary row again.
    const picked = watchItems[index]
    if (picked && amountOnlyLineIssue(picked, a.type) === 'goods') {
      setValue(`items.${index}.amount_only`, false, { shouldDirty: true })
    }
    // Skattereduktion: the article's housework_type decides the line's
    // deduction kind and, when it is a Skatteverket arbetstypskod, its work
    // type too. Legacy articles carry only the kind (`ROT`/`RUT`): those
    // pre-fill the deduction and keep a same-kind arbetstyp already chosen on
    // the row. An article WITHOUT any housework flag, and a goods (vara)
    // article with a ROT/RUT flag (ROT/RUT is labor only), re-defaults the
    // row to no deduction, the same overwrite semantics as description/price
    // above: a material article picked onto a previously RUT-flagged row must
    // not keep claiming a deduction on material. A goods article with a grön
    // teknik installation type does pre-fill it: grön teknik is given on
    // arbete och material. Proformas/delivery notes/self-billing have no
    // deduction model (their rows keep no ⋮ menu either), so they are left
    // untouched. A known business customer gets no deduction at all: it
    // is the buyer's skattereduktion, and only a private person has one.
    if (isInvoiceDoc) {
      const prefill = articleDeductionPrefill(a)
      const canClaim = !selectedCustomer || deductionsAvailable
      const kind = canClaim ? prefill.deductionType : null
      const workType = canClaim ? prefill.workType : null
      const currentWorkType = getValues(`items.${index}.work_type`) ?? null
      const keepCurrentWorkType =
        kind != null && !workType && deductionTypeForWorkType(currentWorkType) === kind
      setValue(`items.${index}.deduction_type`, kind, { shouldDirty: true })
      setValue(
        `items.${index}.work_type`,
        workType ?? (keepCurrentWorkType ? currentWorkType : null),
        { shouldDirty: true },
      )
      if (kind) {
        // Same rule as the manual ⋮ menu: ROT/RUT och periodisering
        // kombineras aldrig på samma rad; avdraget vinner.
        if (getValues(`items.${index}.accrual_balance_account`) != null) {
          setValue(`items.${index}.accrual_period_start`, null)
          setValue(`items.${index}.accrual_period_end`, null)
          setValue(`items.${index}.accrual_balance_account`, null)
        }
        seedLaborHours(index)
      } else {
        setValue(`items.${index}.labor_hours`, null)
        setValue(`items.${index}.housing_designation`, null)
        setValue(`items.${index}.apartment_number`, null)
      }
    }
  }

  // Every change of the currency, a person's, an article's or a VAT
  // registration's: a row's own typed price stays, an article's number is
  // never read as another currency's.
  function changeCurrency(next: Currency) {
    const from = getValues('currency')
    getValues('items').forEach((item, index) => {
      const rowId = fields[index]?.id
      const origin = priceOriginsRef.current?.get(rowId)
      const price = articlePriceOnCurrencyChange(articles.find((a) => a.id === item.article_id), {
        price: item.unit_price,
        from,
        to: next,
        origin,
      })
      if (price === null) return
      // Filled in, it takes away what a refused save said about it.
      setValue(`items.${index}.unit_price`, price, { shouldDirty: true, shouldValidate: !Number.isNaN(price) })
      priceOriginsRef.current?.set(rowId, { ...origin, typed: false })
    })
    setValue('currency', next, { shouldDirty: true })
  }

  function handleCurrencyChange(next: Currency) {
    changeCurrency(next)
    currencyChosenRef.current = true
  }

  function markPriceTyped(rowId: string) {
    priceOriginsRef.current?.set(rowId, { ...priceOriginsRef.current.get(rowId), typed: true })
  }

  // A row's skattereduktion, from its Avdrag cell. The arbetstyp lists are
  // per kind: a ROT code must not survive a switch to RUT (the select would
  // show it as empty while the payload kept the wrong code). ROT/RUT och
  // periodisering kombineras aldrig på samma rad: avdraget vinner.
  function setRowDeduction(index: number, next: DeductionType | null) {
    const item = getValues(`items.${index}`)
    // Copied out before the setValue below changes the live row.
    const before = {
      article_type: articleTypeOf(item?.article_id),
      deduction_type: item?.deduction_type ?? null,
      vat_rate: item?.vat_rate ?? null,
    }
    setValue(`items.${index}.deduction_type`, next, { shouldDirty: true })
    // A ROT/RUT line is work in a home in Sweden, never a service supplied
    // abroad (ML 6 kap. 38 §, 58-59 §§): a line on the services' 0 % moves to
    // the domestic default, and back when the deduction is removed
    // (rateForLineFactsChange).
    const movedRate = registrationVat
      ? null
      : rateForLineFactsChange({
          customer: selectedCustomer,
          override: vatPlanOverride,
          before,
          after: { article_type: before.article_type, deduction_type: next },
        })
    if (movedRate !== null) {
      setValue(`items.${index}.vat_rate`, movedRate, { shouldDirty: true })
    }
    if (next !== null && deductionTypeForWorkType(item?.work_type) !== next) {
      // Grön teknik starts on the installation type the invoice already uses.
      setValue(
        `items.${index}.work_type`,
        next === 'gron_teknik' ? defaultGronTeknikWorkType(watchItems, index) : null,
      )
    }
    if (next === null) {
      setValue(`items.${index}.work_type`, null)
      setValue(`items.${index}.labor_hours`, null)
      setValue(`items.${index}.housing_designation`, null)
      setValue(`items.${index}.apartment_number`, null)
      const id = fields[index]?.id
      if (id) autoHoursRef.current.delete(id)
      return
    }
    if (item?.accrual_balance_account != null) {
      setValue(`items.${index}.accrual_period_start`, null)
      setValue(`items.${index}.accrual_period_end`, null)
      setValue(`items.${index}.accrual_balance_account`, null)
    }
    seedLaborHours(index)
  }

  // Arbetstimmar from the row when it is billed by the hour (6 tim = 6
  // hours), and only while the field is empty: a typed value is the user's.
  function seedLaborHours(index: number) {
    const item = getValues(`items.${index}`)
    if (!item || item.labor_hours != null) return
    const hours = defaultLaborHours(item)
    if (hours === null) return
    setValue(`items.${index}.labor_hours`, hours, { shouldDirty: true })
    const id = fields[index]?.id
    if (id) autoHoursRef.current.add(id)
  }

  // A row whose hours were taken from its quantity keeps following it. A
  // deduction row whose hours are still empty takes them now: the avdrag
  // may be chosen before the unit is switched to tim.
  function followQuantity(index: number) {
    const id = fields[index]?.id
    if (!id) return
    const item = getValues(`items.${index}`)
    // A quantity typed on a row marked amount only (shown where the PDF
    // prints it, on a följesedel) makes it an ordinary row again.
    if (item && amountOnlyLineIssue(item) !== null) {
      setValue(`items.${index}.amount_only`, false, { shouldDirty: true })
    }
    if (!item?.deduction_type) return
    if (item.labor_hours == null) {
      seedLaborHours(index)
      return
    }
    if (!autoHoursRef.current.has(id)) return
    const hours = defaultLaborHours(item)
    if (hours !== null) setValue(`items.${index}.labor_hours`, hours, { shouldDirty: true })
  }

  // "Spara som artikel": persist the current free-text line into the register and
  // back-fill the article_id so the row is now catalog-linked.
  async function saveLineAsArticle(index: number) {
    const item = watchItems[index]
    if (!item?.description?.trim()) {
      toast({ title: t('save_article_need_description'), variant: 'destructive' })
      return
    }
    setSavingArticleIndex(index)
    try {
      const response = await fetch('/api/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: item.description.trim(),
          unit: item.unit || 'st',
          price_excl_vat: Number(item.unit_price) || 0,
          // An article's rate is the Swedish one: another country's says nothing about it.
          vat_rate: registrationVat ? FALLBACK_VAT_RATE : (item.vat_rate ?? FALLBACK_VAT_RATE),
          // The typed unit price is in the invoice's currency: without this an
          // EUR invoice line becomes an SEK article with the EUR number.
          currency: getValues('currency'),
          // Round-trip the deduction flag so the saved article pre-fills the
          // deduction the next time it is picked: the arbetstypskod when the
          // row has one, otherwise the bare kind (ROT/RUT only: grön teknik
          // has no bare kind, its rate needs the installation type).
          housework_type: item.deduction_type
            ? deductionTypeForWorkType(item.work_type) === item.deduction_type
              ? item.work_type
              : item.deduction_type === 'gron_teknik'
                ? null
                : item.deduction_type.toUpperCase()
            : null,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getErrorMessage(result, { context: 'article', statusCode: response.status }))
      }
      const created = result.data as ArticleOption
      // Every article picker on the page reads the shared cache: refresh it
      // (awaited, so the new option resolves before the line points at it).
      await invalidateReferenceData('ref:articles')
      adaptValue(`items.${index}.article_id`, created.id, { shouldDirty: true })
      toast({ title: t('article_saved_title'), description: created.name })
    } catch (error) {
      toast({
        title: t('save_article_failed'),
        description: getErrorMessage(error, { context: 'article' }),
        variant: 'destructive',
      })
    } finally {
      setSavingArticleIndex(null)
    }
  }

  // ---------------------------------------------------------------------
  // Unified entry row: one input in the table's ghost last row. Typing
  // searches the artikelregister; Enter on a highlighted match commits an
  // article line (same side effects as picking the article on a row), Enter
  // on free text commits a free-text product line and moves focus to its
  // price cell. The entry row is never part of the field array until
  // committed, so sort_order and the index-keyed override sets stay stable.
  // ---------------------------------------------------------------------

  // Byte-identical to the previous "Lägg till rad" append defaults: the
  // DEFAULT VAT rate, never the widest permitted one (0% for a
  // reverse-charge / export customer, 25% domestically). shouldFocus off:
  // every caller places the caret itself, and react-hook-form's default would
  // move it into the new row's description after render, so the next article
  // typed after Enter landed in the row just added instead of the entry row.
  function appendProductRow(description: string) {
    append(
      {
        line_type: 'product',
        description,
        quantity: 1,
        unit: 'st',
        unit_price: 0,
        discount_percent: null,
        vat_rate: vatRegistered ? vatRatePlan.defaultRate : 0,
        article_id: null,
        sales_order_item_id: null,
        revenue_account: null,
        deduction_type: null,
        labor_hours: null,
        work_type: null,
        housing_designation: null,
        apartment_number: null,
        brf_org_number: null,
        accrual_period_start: null,
        accrual_period_end: null,
        accrual_balance_account: null,
        dimensions: null,
      },
      { shouldFocus: false },
    )
  }

  // focus 'entry' leaves the caret in the entry row for the next article;
  // 'quantity' (Tab) puts it in the new row's Antal with the 1 selected. The
  // input mounts on the next commit, hence the timeout.
  function commitEntryArticle(articleId: string, focus: 'entry' | 'quantity' = 'entry') {
    const index = fields.length
    appendProductRow('')
    // applyArticle drives the exact same side effects as picking the article
    // on an existing row: description/unit/price, conditional VAT adoption,
    // revenue-account override, ROT/RUT work type, first-line currency.
    applyArticle(index, articleId)
    setEntryQuery('')
    setEntryOpen(false)
    setEntryActiveIdx(-1)
    markRowSettled(index)
    if (focus === 'quantity') {
      window.setTimeout(() => setFocus(`items.${index}.quantity`, { shouldSelect: true }), 0)
      return
    }
    entryInputRef.current?.focus()
  }

  function commitEntryFreeText(text: string) {
    // Enter or Tab commits and the caret lands in the new row's à-pris cell
    // with the 0 selected.
    commitEntryToCell(text, 'unit_price')
  }

  // Commit the entry row and put focus in one cell of the row it became. The
  // ghost cells route here on click (issue #2481): a mouse user starts in the
  // amount, quantity, unit or VAT cell of a row that does not exist yet, so
  // the click births the row (description as typed, possibly empty) and
  // lands in the same cell. The inputs mount on the next commit, hence the
  // timeout; the VAT Select trigger is not a registered field, so it is
  // reached through the data-cell anchor instead of setFocus. The unit cell
  // mounts with its picker open (the ghost shows a chevron): the open list
  // holds focus, and closing it returns focus to the picker's trigger.
  function commitEntryToCell(text: string, cell: EntryGhostCell) {
    const index = fields.length
    appendProductRow(text)
    setEntryQuery('')
    setEntryOpen(false)
    setEntryActiveIdx(-1)
    markRowSettled(index)
    if (cell === 'unit') setUnitPickerOpenRow(index)
    window.setTimeout(() => {
      if (cell === 'unit') {
        setUnitPickerOpenRow(null)
        return
      }
      if (cell === 'quantity' || cell === 'unit_price') {
        setFocus(`items.${index}.${cell}`, { shouldSelect: true })
        return
      }
      const trigger = document.querySelector<HTMLElement>(
        `#invoice-editor-row-${index} [data-cell="${cell}"]`,
      )
      trigger?.focus()
    }, 0)
  }

  // Free-text / blank row: explanatory text under an item, or an empty
  // spacer. Carries no amounts and never books. Not offered for a received
  // självfaktura (the self-billed endpoint has no line_type and rejects
  // zero-amount rows).
  function addTextRow() {
    const index = fields.length
    append({
      line_type: 'text',
      description: '',
      quantity: 0,
      unit: '',
      unit_price: 0,
      discount_percent: null,
      vat_rate: 0,
      article_id: null,
      sales_order_item_id: null,
      revenue_account: null,
      deduction_type: null,
      labor_hours: null,
      work_type: null,
      housing_designation: null,
      apartment_number: null,
      brf_org_number: null,
      accrual_period_start: null,
      accrual_period_end: null,
      accrual_balance_account: null,
      dimensions: null,
    })
    markRowSettled(index)
    window.setTimeout(() => setFocus(`items.${index}.description`), 0)
  }

  // Brief background settle on a freshly committed row; the CSS animation
  // (globals.css .row-settle) collapses under prefers-reduced-motion. The
  // timeout clears the class even if animationend never fires.
  function markRowSettled(index: number) {
    setSettleIndex(index)
    window.setTimeout(() => {
      setSettleIndex((current) => (current === index ? null : current))
    }, 800)
  }

  // Commit the entry row the way a resolved key action says to. Shared by the
  // keyboard handlers and the "Lägg till rad" button so there is one rule for
  // what a commit means, whatever triggered it.
  function runEntryAction(action: EntryKeyAction, matches: ArticleOption[]) {
    if (action.kind === 'article') commitEntryArticle(matches[action.index].id, action.focus)
    else if (action.kind === 'free_text') commitEntryFreeText(action.text)
  }

  function handleEntryKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // An open IME composition (Gboard autocorrect on Android) reports every
    // keydown as keyCode 229 / 'Unidentified', the action key included:
    // acting on one would commit the pre-correction text, and arrowing would
    // fight the candidate list. The keyup below picks the press back up once
    // the composition has ended (issue #2447).
    if (isComposingKey(e.nativeEvent)) {
      entryComposingKeyRef.current = true
      return
    }
    entryComposingKeyRef.current = false
    const matches = filterArticleSuggestions(articles, entryQuery)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!entryOpen) setEntryOpen(true)
      if (matches.length) setEntryActiveIdx((i) => Math.min(i + 1, matches.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setEntryActiveIdx((i) => Math.max(i - 1, -1))
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      // Tab commits like Enter (issue #2481): before, it left the typed text
      // stranded in the entry row and submit failed on "at least one row".
      // An empty Tab passes through so the row is not a focus trap; an empty
      // Enter is swallowed so it never submits the form.
      const action = resolveEntryKey({
        key: e.key,
        shiftKey: e.shiftKey,
        query: entryQuery,
        open: entryOpen,
        activeIdx: entryActiveIdx,
        matchCount: matches.length,
      })
      if (e.key === 'Enter' || action.kind !== 'none') e.preventDefault()
      runEntryAction(action, matches)
    } else if (e.key === 'Escape') {
      // Close only the suggestions; the host dialog ignores Escape anyway.
      e.stopPropagation()
      setEntryOpen(false)
      setEntryActiveIdx(-1)
    }
  }

  // The other half of the IME handling: Android delivers the action key as a
  // composing keydown, then compositionend (which flushes the corrected text
  // into entryQuery), then a keyup carrying the real key. That keyup is the
  // only honest chance to act on the press, and only right after a keydown we
  // swallowed, so a desktop Enter can never commit twice.
  function handleEntryKeyUp(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!entryComposingKeyRef.current) return
    entryComposingKeyRef.current = false
    if (e.key !== 'Enter' || isComposingKey(e.nativeEvent)) return
    const matches = filterArticleSuggestions(articles, entryQuery)
    runEntryAction(
      resolveEntryKey({
        key: 'Enter',
        query: entryQuery,
        open: entryOpen,
        activeIdx: entryActiveIdx,
        matchCount: matches.length,
      }),
      matches,
    )
  }

  // Keyboard-free commit (issue #2447): a touch keyboard has no Tab, and an
  // IME can swallow Enter, so the entry row also needs a visible button. Same
  // rule as Enter, down to a highlighted suggestion winning; with nothing
  // typed it adds a blank product row, which is what the explicit add-row
  // button did before the entry row replaced it.
  function addEntryRow() {
    const matches = filterArticleSuggestions(articles, entryQuery)
    const action = resolveEntryKey({
      key: 'Enter',
      query: entryQuery,
      open: entryOpen,
      activeIdx: entryActiveIdx,
      matchCount: matches.length,
    })
    if (action.kind !== 'none') {
      runEntryAction(action, matches)
      return
    }
    // Nothing typed: add the blank product row and start in its description,
    // the same landing addTextRow gives.
    const index = fields.length
    appendProductRow('')
    setEntryQuery('')
    setEntryOpen(false)
    setEntryActiveIdx(-1)
    markRowSettled(index)
    window.setTimeout(() => setFocus(`items.${index}.description`), 0)
  }

  // Open/close the per-row article re-link strip (row ⋮ menu). Closing never
  // clears the article link: unlike the account override, the link is data on
  // the row; detaching goes through the strip's "Egen rad" option instead.
  function toggleArticlePicker(index: number) {
    setArticlePickerRows((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  // Apply the company settings ONCE per editor instance. The settings row is
  // a live SWR value: a background revalidation must not re-run the
  // create-mode prefills below over notes or a reference the user has since
  // typed. The gates read each time (vatRegistered, dimensions, payment
  // links) are cheap and deliberately re-applied too, they are not user input.
  const settingsAppliedRef = useRef(false)
  useEffect(() => {
    const data = companySettings
    if (!data || settingsAppliedRef.current) return
    settingsAppliedRef.current = true
    if (data?.invoice_default_notes) {
      setDefaultNotes(data.invoice_default_notes)
      if (!isEditMode && !isCopyMode) {
        setValue('notes', data.invoice_default_notes)
      }
    }
    // Pre-fill "Vår referens" from the company default: only when creating a
    // fresh invoice, so an edited draft's own reference is never overwritten.
    if (!isEditMode && !isCopyMode && data?.default_our_reference) {
      setValue('our_reference', data.default_our_reference)
    }
    if (data?.accounting_method === 'cash' || data?.accounting_method === 'accrual') {
      setAccountingMethod(data.accounting_method)
    }
    // An explicit per-invoice flag (edit mode) wins; only fall back to the
    // company-wide setting when creating or when the draft never set one.
    if (typeof data?.ore_rounding === 'boolean' && initialOreRounding == null) {
      setOreRounding(data.ore_rounding)
    }
    setLogoUrl(data?.logo_url ?? null)
    if (typeof data?.vat_registered === 'boolean') {
      setVatRegistered(data.vat_registered)
    }
    // Gates the dimension affordances (header default + per-row override).
    setDimensionsEnabled(data?.dimensions_enabled === true)
    // Gates the payment-link section (opt-in on the invoice settings page).
    setPaymentLinksEnabled(data?.invoice_payment_links_enabled === true)
  // The initial-mode flags and the draft's own rounding are fixed for the
  // editor's lifetime; setValue is stable (react-hook-form).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companySettings])

  useEffect(() => {
    if (vatRegistered || !company?.id) {
      setRegistryVat(null)
      return
    }
    let cancelled = false
    ;(async () => {
      const { data } = await supabase
        .from('companies')
        .select('registration:tic_snapshot->registration')
        .eq('id', company.id)
        .maybeSingle()
      if (!cancelled) setRegistryVat(registryRegistrationsOf(data)?.vat ?? null)
    })()
    return () => {
      cancelled = true
    }
    // supabase is a stable reference from createClient() at top of component
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vatRegistered, company?.id])

  // First-invoice detection (issue #520): captured at page load so the
  // post-create flow can offer the logo prompt for genuinely first-time
  // invoices only. head:true keeps it cheap: no rows pulled.
  useEffect(() => {
    if (!company?.id) return
    let cancelled = false
    ;(async () => {
      const { count } = await supabase
        .from('invoices')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', company.id)
      if (!cancelled) setHadZeroInvoices(count === 0 || count === null)
    })()
    return () => {
      cancelled = true
    }
    // supabase is a stable reference from createClient() at top of component
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company?.id])

  // Preview the next invoice number so the user can catch a mis-set
  // sequence/prefix before committing. The actual allocator still runs
  // atomically at create time; this is read-only.
  useEffect(() => {
    if (!company?.id) return
    // A draft that already has its number keeps it: no "next number"
    // preview. An unnumbered draft (Spara som utkast) gets one at send.
    if ((isEditMode && initial?.invoice_number) || watchDocumentType === 'delivery_note') {
      setNumberPreview(null)
      setSeriesContinuation(null)
      return
    }
    let cancelled = false
    const confirmReads = confirmReadsRef.current
    const outdated = () => cancelled || confirmReads !== confirmReadsRef.current
    fetch(`/api/invoices/next-number?document_type=${encodeURIComponent(watchDocumentType)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (outdated()) return
        const read = readNextNumberPreview(res)
        setNumberPreview(read.preview)
        setSeriesContinuation(read.continuation)
      })
      .catch(() => {
        if (outdated()) return
        setNumberPreview(null)
        setSeriesContinuation(null)
      })
    return () => {
      cancelled = true
    }
  }, [company?.id, watchDocumentType, isEditMode, initial?.invoice_number, numberReads])

  useEffect(() => {
    // After a save of the picked card from the editor, this run is the refresh
    // that save asked for: read the card as it stood before, once.
    const cardBeforeEdit = cardBeforeEditRef.current
    cardBeforeEditRef.current = null
    const customer = watchCustomerId ? customers.find((c) => c.id === watchCustomerId) : null
    // Another customer was picked. Otherwise it is the same one, in a list that was read again.
    const switched = customerChangedForReference(followedCustomerRef.current, watchCustomerId)
    if (customer || !watchCustomerId) {
      if (dropsOwnDeduction(followedCustomerRef.current, watchCustomerId) && getValues('deduction_amount')) {
        adaptValue('deduction_amount', '', { shouldDirty: true })
      }
      followedCustomerRef.current = watchCustomerId || null
    }
    if (watchCustomerId) {
      setSelectedCustomer(customer || (customersLoading && initialCustomer?.id === watchCustomerId ? initialCustomer : null))

      // Skip the derived side-effects (due_date, VAT rate snap) the first time
      // we resolve a pre-filled customer in edit mode: those values came from
      // the saved draft and must not be overwritten. Applied normally on every
      // subsequent (user-initiated) customer change, and always in create mode.
      if (customer) {
        // Omvänd betalningsskyldighet needs a Swedish business as buyer: any
        // other customer unticks it. Under it the rate plan is the invoice's
        // own (0 % only) once the buyer's Swedish VAT number is on the card.
        const isSwedishBusiness = customer.customer_type === 'swedish_business'
        if (!isSwedishBusiness) setDomesticReverseCharge(false)
        const nextPlan =
          registrationPlanRef.current(customer) ??
          resolveLineVatRates(
            customer,
            storedOutsideScope
              ? OUTSIDE_SCOPE
              : isSwedishBusiness && domesticReverseChargeArmedRef.current
                ? DOMESTIC_REVERSE_CHARGE
                : carriedVatPairRef.current(customer.id),
          )
        const nextDefaultRate = nextPlan.defaultRate
        if (didInitialCustomerSync.current) {
          // Update due date based on customer payment terms, counted from the
          // invoice date the form is actually on: picking a customer after
          // setting fakturadatum to the 31st must give the 31st + terms, not
          // today + terms. This fill is the second writer of due_date, and the
          // only one that knows a term the date pair cannot show (fakturadatum
          // may be empty here), so it hands that term to the sync baseline.
          // After a save of this same card only a changed term moves it: an
          // unchanged one keeps the invoice's due date, a hand-picked one too.
          const termsEdited =
            cardBeforeEdit?.id === customer.id && cardBeforeEdit.default_payment_terms !== customer.default_payment_terms
          // A självfaktura's förfallodatum read off the document is the
          // customer's own, never replaced by the terms on its card.
          if (customer.default_payment_terms != null && !inboxReadingRef.current?.due_date) {
            const fill = planCustomerTermsFill({
              invoiceDate: getValues('invoice_date') || '',
              // A private person's invoice is due within 50 days
              // (konsumentkreditlagen): a longer term on the card is held there.
              terms: consumerInvoiceTerms(
                customer.default_payment_terms,
                customer.customer_type,
                getValues('invoice_date') || todayIsoStockholm(),
              ),
              today: todayIsoStockholm(),
            })
            // A list that is read again has a new term only for a date that
            // still is what the card gave: one that a person picked, or that a
            // saved draft came with, is never moved by it.
            const termsReadAgain =
              filledTermsRef.current === dueDateSyncRef.current.terms && filledTermsRef.current !== fill.terms
            if (switched || termsEdited || termsReadAgain) {
              adaptValue('due_date', fill.dueDate)
              dueDateSyncRef.current = { ...dueDateSyncRef.current, terms: fill.terms }
              filledTermsRef.current = fill.terms
            }
          }

          // Move only the lines still sitting on the OLD customer's default
          // rate onto the new one: the switch must not leave a stale 25% on a
          // reverse-charge invoice, nor a stale 0% on a domestic one. A line
          // the user moved off that default stays put: 12% on a Stockholm
          // hotel night sold to a German company is lawful (taxed where
          // performed, ML 6 kap.) and snapping it to 0% would destroy it.
          // A plan locked to 0 % (omvänd betalningsskyldighet) takes every
          // line: no other rate is lawful under it (planVatPlanSnap).
          if (didSeedVatSnapBaseline.current) {
            for (const snap of planVatPlanSnap({
              items: withArticleTypes(watchItems),
              previousDefaultRate: previousDefaultRateRef.current,
              previous: previousLineDefaultsRef.current,
              next: nextPlan,
            })) {
              adaptValue(`items.${snap.index}.vat_rate`, snap.rate)
            }
            // Article lines follow the new customer's language, unless the
            // user changed their text (planArticleNameSwap).
            for (const swap of planArticleNameSwap({
              items: getValues('items') ?? [],
              articles: articlesRef.current,
              from: previousLanguageRef.current,
              to: documentLanguageOf(customer),
            })) {
              adaptValue(`items.${swap.index}.description`, swap.description, { shouldDirty: true })
            }
          }
        }
        previousLanguageRef.current = documentLanguageOf(customer)
        previousDefaultRateRef.current = nextDefaultRate
        previousLineDefaultsRef.current = nextPlan
        didSeedVatSnapBaseline.current = true
        didInitialCustomerSync.current = true
      }
    }
    // Er referens from the customer card (its Fakturareferens, else its
    // contact person): into an empty field, replacing only what the editor
    // itself put there, never what the user typed. Only when the customer
    // changes: this effect also re-runs
    // on a refreshed customer list, which must not refill a field the user
    // emptied, and a saved draft's own customer never replaces its value.
    // After a save of the picked card each is planned again only when its
    // card source changed in that save (cardEditReplans).
    // Never for a received självfaktura (no references).
    if (mode === 'self_billed') return
    if (watchCustomerId && !customer) return
    const edited = customer && cardBeforeEdit?.id === customer.id ? cardEditReplans(cardBeforeEdit, customer) : null
    const planReference = switched || Boolean(edited?.reference)
    const planMarking = switched || Boolean(edited?.marking)
    if (planReference) {
      const current = getValues('your_reference') ?? ''
      const plan = planYourReferencePrefill({
        current,
        prefilled: prefilledReferenceRef.current,
        customerReference: customerCardReference(customer),
      })
      prefilledReferenceRef.current = plan.prefilled
      if (plan.value !== current) adaptValue('your_reference', plan.value, { shouldDirty: true })
    }
    if (planMarking) {
      // Märkning from the card's Märkning (crm#1477), by the same rule.
      const currentMarking = getValues('invoice_marking') ?? ''
      const markingPlan = planMarkingPrefill({
        current: currentMarking,
        prefilled: prefilledMarkingRef.current,
        customer,
      })
      prefilledMarkingRef.current = markingPlan.prefilled
      if (markingPlan.value !== currentMarking) adaptValue('invoice_marking', markingPlan.value, { shouldDirty: true })
    }
  }, [watchCustomerId, customers, customersLoading, initialCustomer, adaptValue, getValues, mode, storedOutsideScope])

  // One-click VIES check from the draft (#2749). /api/vat/validate has
  // already stamped the customer row; mirror it on the local copy so the
  // rate plan flips to reverse charge, and move the lines still sitting on
  // the old default (25 %) onto the new one (0 %) exactly like a customer
  // switch: a rate the user set deliberately stays put. The session cache is
  // left alone: SWR revalidates it on its own schedule with the server value.
  function handleCustomerVatValidated(result: { vat_number: string }) {
    if (!selectedCustomer) return
    const validatedCustomer: Customer = {
      ...selectedCustomer,
      vat_number: result.vat_number,
      vat_number_validated: true,
      vat_number_validated_at: new Date().toISOString(),
    }
    const validatedPlan =
      registrationPlanRef.current(validatedCustomer) ??
      resolveLineVatRates(validatedCustomer, carriedVatPairRef.current(validatedCustomer.id))
    const nextDefaultRate = validatedPlan.defaultRate
    const snaps = planCustomerSwitchVatSnap({
      items: withArticleTypes(watchItems),
      previousDefaultRate: previousDefaultRateRef.current,
      nextDefaultRate,
      previous: previousLineDefaultsRef.current,
      next: validatedPlan,
    })
    for (const snap of snaps) {
      adaptValue(`items.${snap.index}.vat_rate`, snap.rate, { shouldDirty: true })
    }
    previousDefaultRateRef.current = nextDefaultRate
    previousLineDefaultsRef.current = validatedPlan
    setSelectedCustomer(validatedCustomer)
  }

  async function handleCreateCustomer(data: CreateCustomerInput) {
    setIsCreatingCustomer(true)

    const response = await fetch('/api/customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })

    const result = await response.json()

    if (!response.ok) {
      toast({
        title: t('create_customer_failed_title'),
        description: getErrorMessage(result, { context: 'customer' }),
        variant: 'destructive',
      })
    } else {
      toast({
        title: t('customer_created_title'),
        description: t('customer_created_description', { name: data.name }),
      })
      pendingCustomerRef.current = result.data
      // The selection effect above picks the pending customer up as soon as
      // the refreshed shared list contains it.
      await invalidateReferenceData('ref:customers')
      setIsCreateCustomerOpen(false)
    }

    setIsCreatingCustomer(false)
  }

  // The picked customer's card was saved from the editor. EditCustomerDialog
  // then refreshes the cached register, and the refreshed row re-runs the
  // customer sync effect above, the path every customer change takes: the
  // VAT plan, the type badge and the Kund lines follow the card as saved, and
  // the lines on the old default rate move only if that default changed. What
  // the user set on the invoice moves only with the card field it comes from:
  // the due date with the terms, Er referens with the Fakturareferens (or the
  // contact person), Märkning with the card's Märkning.
  function handleCustomerEdited() {
    // The effect compares the refreshed card with this one.
    cardBeforeEditRef.current = selectedCustomer
    // The preview prints the card (name, address): render it again.
    setPreviewRefreshKey((key) => key + 1)
  }

  const subtotal = watchItems.reduce((sum, item) => {
    return sum + computeLineNet(item.quantity || 0, item.unit_price || 0, item.discount_percent)
  }, 0)

  const documentCarriesVat = vatRegistered && mode !== 'self_billed' && watchDocumentType !== 'delivery_note'
  // The VAT registration in another country, as it stands for a customer. It
  // comes before every Swedish statement below: under it none of them is made.
  const registrationVatFor = (customer: Customer | null) => {
    if (!registrationChoice || !documentCarriesVat) return null
    const registration = vatRegistrations.find(
      (row) => row.vat_registration_id === registrationChoice.vat_registration_id,
    )
    if (!registration) return null
    const choice = registrationChoiceFor(registrationChoice, registration, customer)
    const sale: RegistrationSale = { registration, purpose: choice.purpose }
    return { choice, registration, sale, plan: registrationVatRatePlan(sale) }
  }
  const registrationVat = registrationVatFor(selectedCustomer)
  registrationPlanRef.current = (customer) => registrationVatFor(customer)?.plan ?? null

  // Omvänd betalningsskyldighet (crm#1007) applies where a VAT-registered
  // seller issues a document that carries VAT to a Swedish business. Once the
  // buyer's Swedish VAT number is on the customer card the rules are the
  // invoice's own (0 %, 3231, ruta 41); until then they stay the customer's,
  // as the server would book them, and the checkbox says what is missing.
  domesticReverseChargeArmedRef.current = domesticReverseCharge && documentCarriesVat && !registrationVat
  // A räntefaktura draft keeps its own treatment: no checkbox can restate it.
  const outsideScopeOn = storedOutsideScope && vatRegistered && mode !== 'self_billed'
  const outsideScopeRules = outsideScopeOn && selectedCustomer ? resolveInvoiceVatRules(selectedCustomer, OUTSIDE_SCOPE) : null
  const domesticReverseChargeAvailable =
    selectedCustomer?.customer_type === 'swedish_business' && documentCarriesVat && !storedOutsideScope && !registrationVat
  const domesticReverseChargeOn = domesticReverseCharge && domesticReverseChargeAvailable
  const domesticReverseChargeRules =
    domesticReverseChargeOn && selectedCustomer ? resolveInvoiceVatRules(selectedCustomer, DOMESTIC_REVERSE_CHARGE) : null
  const buyerVatNumberMissing = domesticReverseChargeRules?.ok === false
  // Organisationsnummer + 01; null for a masked personnummer (enskild firma).
  const derivedBuyerVatNumber = buyerVatNumberMissing ? deriveSwedishVatNumber(selectedCustomer?.org_number) : null
  // What the invoice carries from its source for the customer picked now. The
  // ticked checkbox is the person's own statement, so it comes first. Read off
  // the form's customer, not the loaded card: a save before the list has
  // loaded must not lose the statement.
  const carriedVatApplies = documentCarriesVat && !domesticReverseChargeOn && !registrationVat
  // The checkbox left out: what stands once it is unticked or the customer
  // it belongs to is left.
  const carriedVatFor = (customerId: string, choice: GoodsDestinationChoice | null) =>
    carriedVatSource && documentCarriesVat && customerId
      ? carriedInvoiceVat(carriedVatSource, customerId, choice)
      : ({ kind: 'customer' } as const)
  const carriedVat =
    domesticReverseChargeOn || registrationVat
      ? ({ kind: 'customer' } as const)
      : carriedVatFor(watchCustomerId, goodsDestination)
  carriedVatPairRef.current = (customerId) => {
    const carried = carriedVatFor(customerId, goodsDestination)
    return carried.kind === 'stated' ? carried.pair : null
  }
  const carriedVatRules =
    carriedVat.kind === 'stated' && selectedCustomer ? resolveInvoiceVatRules(selectedCustomer, carriedVat.pair) : null
  // Goods that leave a country without VAT, and nobody has said for where.
  const goodsDestinationOpen =
    carriedVat.kind === 'choose' ||
    (registrationVat !== null &&
      registrationSaleNeedsDestination(registrationVat.choice.purpose) &&
      !registrationVat.choice.delivery_country)
  // Why the registration refuses the invoice as it stands, by the rules the save applies.
  const registrationRefusal =
    registrationVat && !goodsDestinationOpen
      ? registrationProblem(registrationVat.sale, registrationVat.choice, {
          customer: selectedCustomer,
          invoiceDate: watchInvoiceDate || '',
          currency: watchCurrency,
          cashMethod: accountingMethod === 'cash',
          defaultRate: registrationVat.plan.defaultRate,
          items: watchItems ?? [],
        })
      : null
  const goodsDestinationShown =
    carriedVatApplies && Boolean(watchCustomerId) && carriesOwnVat(carriedVatSource?.vat_statement) &&
    Boolean(carriedVatSource?.vat_statement?.delivery_country)
  // The invoice's own VAT treatment on the wire: a registration, ticked or
  // carried states it; a draft that had one it no longer has clears it;
  // anything else leaves a stored one alone.
  const vatStatement = registrationVat
    ? registrationStatement(registrationVat.choice)
    : carriedVat.kind === 'stated'
      ? carriedVat.pair
      : domesticReverseChargeStatement({
          checked: domesticReverseChargeOn,
          stored:
            storedDomesticReverseCharge ||
            storedRegistration ||
            (isEditMode && carriedVatApplies && carriesOwnVat(carriedVatSource?.vat_statement)),
        })

  // A saved edit that leaves the stored statement as it is leaves it out, so a
  // correction saved from elsewhere meanwhile stands (the PATCH keeps it). A
  // send states what its confirm shows.
  const vatStatementAsStored = registrationVat
    ? registrationVat.choice === openedRegistration
    : carriedVat.kind === 'stated' && carriedVat.pair === carriedVatSource?.vat_statement
  const vatStatementToSave = isEditMode && vatStatementAsStored ? undefined : vatStatement

  // The whole document as a request says it, so there is no list of fields to
  // keep up. A field opened and left empty is '' and was undefined: no change.
  documentNowRef.current = () =>
    goodsDestinationOpen || carriedVatRules?.ok === false || registrationRefusal !== null
      ? null
      : JSON.stringify(
          buildInvoiceWritePayload(withQuoteValidity(getValues()), { oreRounding, defaultDims, vatStatement }),
          (_key, value) => (value === '' ? undefined : value),
        )

  const vatRules = registrationVat
    ? { treatment: 'foreign_registration' as const, rate: registrationVat.plan.defaultRate, momsRuta: null }
    : outsideScopeRules?.ok
      ? outsideScopeRules.rules
      : domesticReverseChargeRules?.ok
        ? domesticReverseChargeRules.rules
        : carriedVatRules?.ok
          ? carriedVatRules.rules
          : selectedCustomer
            ? getVatRules(
                selectedCustomer.customer_type,
                selectedCustomer.vat_number_validated,
                selectedCustomer.country,
                selectedCustomer.services_supplied_abroad,
              )
            : null

  // Rendered options and the default are deliberately two different sets:
  // `options` is what may LAWFULLY appear on a line (getPermittedVatRates),
  // `defaultRates` / `defaultRate` is what the form OFFERS by itself
  // (getAvailableVatRates). See components/invoices/line-vat-rates.ts.
  const vatPlanOverride = outsideScopeOn
    ? OUTSIDE_SCOPE
    : domesticReverseChargeOn
      ? DOMESTIC_REVERSE_CHARGE
      : carriedVat.kind === 'stated'
        ? carriedVat.pair
        : null
  const vatRatePlan = registrationVat?.plan ?? resolveLineVatRates(selectedCustomer, vatPlanOverride)

  // The invoice goes under another VAT number, or is another kind of sale
  // under the same one: the lines move to what the new one has
  // (planRegistrationSnap). Back under the Swedish number an article's line
  // takes the article's own rate again, and no line keeps an account that
  // belongs to a registration: the save refuses one there.
  function changeRegistration(next: RegistrationChoice | null) {
    setRegistrationChoice(next)
    const registration = next && vatRegistrations.find((row) => row.vat_registration_id === next.vat_registration_id)
    const swedishStatement =
      domesticReverseCharge && selectedCustomer?.customer_type === 'swedish_business'
        ? DOMESTIC_REVERSE_CHARGE
        : carriedVatPairRef.current(watchCustomerId)
    const nextPlan = registration
      ? registrationVatRatePlan({ registration, purpose: next.purpose })
      : resolveLineVatRates(selectedCustomer, swedishStatement)
    const rows = getValues('items') ?? []
    for (const snap of planRegistrationSnap({ items: withArticleTypes(rows), previous: vatRatePlan, next: nextPlan })) {
      setValue(`items.${snap.index}.vat_rate`, snap.rate, { shouldDirty: true })
    }
    previousDefaultRateRef.current = nextPlan.defaultRate
    previousLineDefaultsRef.current = nextPlan
    if (registration) return
    const registered = accountsInRegistrations(vatRegistrations)
    rows.forEach((row, index) => {
      const article = row.article_id ? articles.find((candidate) => candidate.id === row.article_id) : undefined
      if (article) {
        const facts = { article_type: article.type, deduction_type: row.deduction_type, vat_rate: article.vat_rate }
        setValue(`items.${index}.vat_rate`, articleLineRate(selectedCustomer, swedishStatement, facts), { shouldDirty: true })
      }
      if (row.revenue_account && registered.has(row.revenue_account)) {
        const own = article?.revenue_account ?? null
        setValue(`items.${index}.revenue_account`, own && !registered.has(own) ? own : null, { shouldDirty: true })
      }
    })
  }

  function handleRegistrationPick(registration: VatRegistrationDto | null) {
    changeRegistration(registration ? pickedRegistration(registration, selectedCustomer) : null)
    // An article picked later does not take the invoice out of the country's currency.
    articleCurrencyRef.current = null
    // The country's VAT is stated in its own currency. As with an article's
    // currency, only on an invoice that has no amounts yet and no currency
    // somebody chose: a change later would relabel the amounts on it. The one
    // set here follows the next pick, and gives way under the Swedish number.
    const current = getValues('currency')
    const earlier = registrationCurrencyRef.current?.set === current ? registrationCurrencyRef.current : null
    if (linesHaveAmounts(watchItems ?? []) || (dirtyFields.currency && !earlier)) return
    const replaced = earlier?.replaced ?? current
    const own = registration ? currencies.find((each) => each === registration.currency) : undefined
    registrationCurrencyRef.current = own ? { set: own, replaced } : null
    if ((own ?? replaced) !== current) changeCurrency(own ?? replaced)
  }

  // Ticking moves every priced line to 0 % (the only lawful rate under
  // omvänd betalningsskyldighet); unticking moves them back to the
  // customer's default, or the carried statement's, like a customer switch
  // (line-vat-rates.ts).
  function handleDomesticReverseChargeChange(next: boolean) {
    setDomesticReverseCharge(next)
    if (!selectedCustomer) return
    const nextPlan = resolveLineVatRates(
      selectedCustomer,
      next ? DOMESTIC_REVERSE_CHARGE : carriedVatPairRef.current(selectedCustomer.id),
    )
    for (const snap of planVatPlanSnap({
      items: watchItems ?? [],
      previousDefaultRate: previousDefaultRateRef.current,
      next: nextPlan,
    })) {
      setValue(`items.${snap.index}.vat_rate`, snap.rate, { shouldDirty: true })
    }
    previousDefaultRateRef.current = nextPlan.defaultRate
    previousLineDefaultsRef.current = nextPlan
  }

  // Where the goods go for this customer, answered: the lines move to the
  // answer's rates like a customer switch (line-vat-rates.ts).
  function handleGoodsDestinationChange(deliveryCountry: string | null) {
    if (!selectedCustomer) return
    const choice: GoodsDestinationChoice = { customer_id: watchCustomerId, delivery_country: deliveryCountry }
    setGoodsDestination(choice)
    const carried = carriedVatFor(watchCustomerId, choice)
    const nextPlan = resolveLineVatRates(selectedCustomer, carried.kind === 'stated' ? carried.pair : null)
    for (const snap of planVatPlanSnap({
      items: withArticleTypes(watchItems),
      previousDefaultRate: previousDefaultRateRef.current,
      previous: previousLineDefaultsRef.current,
      next: nextPlan,
    })) {
      setValue(`items.${snap.index}.vat_rate`, snap.rate, { shouldDirty: true })
    }
    previousDefaultRateRef.current = nextPlan.defaultRate
    previousLineDefaultsRef.current = nextPlan
  }

  // One click from the checkbox's notice: the buyer's Swedish VAT number,
  // derived from its organisationsnummer, saved on the customer card. Mirrored
  // on the local copy like a VIES check (handleCustomerVatValidated), so the
  // lines move to 0 % at once; the session cache catches up on its own.
  async function handleUseBuyerVatNumber(vatNumber: string) {
    if (!selectedCustomer || isSavingBuyerVatNumber) return
    setIsSavingBuyerVatNumber(true)
    try {
      const response = await fetch(`/api/customers/${encodeURIComponent(selectedCustomer.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vat_number: vatNumber }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getErrorMessage(result, { locale, context: 'customer', statusCode: response.status }))
      }
      const savedVatNumber: string = result?.data?.vat_number ?? vatNumber
      const updatedCustomer: Customer = { ...selectedCustomer, vat_number: savedVatNumber }
      // A VAT number from another country picked while the card was saved
      // decides the rates of the lines, and has set them.
      if (!registrationPlanRef.current(updatedCustomer)) {
        const nextPlan = resolveLineVatRates(updatedCustomer, DOMESTIC_REVERSE_CHARGE)
        for (const snap of planVatPlanSnap({
          items: watchItems ?? [],
          previousDefaultRate: previousDefaultRateRef.current,
          next: nextPlan,
        })) {
          adaptValue(`items.${snap.index}.vat_rate`, snap.rate, { shouldDirty: true })
        }
        previousDefaultRateRef.current = nextPlan.defaultRate
        previousLineDefaultsRef.current = nextPlan
      }
      setSelectedCustomer(updatedCustomer)
      toast({ title: tForm('domestic_reverse_charge_vat_saved', { number: savedVatNumber }) })
    } catch (error) {
      toast({
        title: tForm('domestic_reverse_charge_vat_save_failed'),
        description: getErrorMessage(error, { locale, context: 'customer' }),
        variant: 'destructive',
      })
    } finally {
      setIsSavingBuyerVatNumber(false)
    }
  }
  // Effective rates of the priced lines, as the server will store them: an
  // absent rate falls back to the customer default (build-invoice-write).
  // Empty for a non-momsregistrerad seller, who charges nothing.
  const effectiveLineVatRates = vatRegistered
    ? (watchItems ?? [])
        .filter((item) => item?.line_type !== 'text')
        .map((item) => item?.vat_rate ?? vatRatePlan.defaultRate)
    : []
  // Why the treatment is what it is (#2749, #2558): the same sentence the
  // draft page, the MCP approval card and the API responses carry. Empty
  // when there is nothing to explain. Swedish VAT to an EU customer whose
  // reverse charge is blocked needs an explicit confirm before creation.
  // A räntefaktura's treatment is its own, not the customer's, and so is one
  // carried from the source: nothing to explain.
  const statedVatHolds = carriedVatRules?.ok === true && !carriedVatRules.explainFromCustomer
  const vatWarnings =
    selectedCustomer && vatRegistered && !outsideScopeOn && !statedVatHolds && !registrationVat
      ? explainVatTreatment(selectedCustomer, effectiveLineVatRates)
      : []
  const needsSwedishVatAcknowledgement = requiresSwedishVatAcknowledgement(vatWarnings, effectiveLineVatRates)
  // A non-momsregistrerad company never charges VAT: hide the Moms column and
  // book every line momsfritt. `vatRegistered` is the single switch the whole
  // form keys off: no rate picker, no warning, no VAT in the totals/preview.
  // The API enforces the same (forces 0% server-side), so a stale hidden field
  // value can't smuggle VAT onto the invoice.
  // The Moms column itself shows only when a row's rate differs from the
  // customer's default (lib/invoices/editor/rows.ts); otherwise the row menu
  // changes a rate and Summering shows the VAT.
  const showVatColumn = shouldShowVatColumn({
    vatRegistered,
    defaultRate: vatRatePlan.defaultRate,
    rates: (watchItems ?? []).filter((item) => item?.line_type !== 'text').map((item) => item?.vat_rate),
  })

  // A received self-bill books the customer's document VAT per rate, on the
  // summed base and spread over the lines, from the five fields the
  // self-billed endpoint takes (crm#1367): Summering shows those figures, so
  // the screen is what registering it books.
  const selfBilledFigures = mode === 'self_billed'
    ? selfBilledSaleAmounts(
        watchItems.map((item) => ({
          quantity: item.quantity || 0,
          unit_price: item.unit_price || 0,
          vat_rate: item.vat_rate,
        })),
        vatRules?.rate ?? 25,
      )
    : null

  // Calculate per-item VAT. When not VAT-registered every rate is forced to 0
  // so vatAmount stays 0 and total === subtotal.
  const vatByRate = new Map<number, { base: number; vat: number }>()
  let vatAmount = 0
  if (selfBilledFigures?.ok) {
    vatAmount = selfBilledFigures.vatAmount
    for (const group of selfBilledFigures.byRate) vatByRate.set(group.rate, { base: group.base, vat: group.vat })
  } else {
    for (const item of watchItems) {
      const rate = vatRegistered ? (item.vat_rate ?? (vatRules?.rate || 25)) : 0
      const lineTotal = computeLineNet(item.quantity || 0, item.unit_price || 0, item.discount_percent)
      const lineVat = computeLineVat(lineTotal, rate)
      vatAmount += lineVat
      // Summering groups the priced lines; a text row has no rate of its own.
      if (item.line_type === 'text') continue
      const existing = vatByRate.get(rate) || { base: 0, vat: 0 }
      existing.base = roundOre(existing.base + lineTotal)
      existing.vat = roundOre(existing.vat + lineVat)
      vatByRate.set(rate, existing)
    }
  }
  const total = selfBilledFigures?.ok ? selfBilledFigures.total : subtotal + vatAmount
  // The treatment the write path derives for the header.
  const headerVatTreatment = deriveInvoiceVatHeader(vatRules ?? getVatRules('swedish_business'), effectiveLineVatRates, {
    vatRegistered,
  }).vat_treatment
  // Summering's VAT lines: a 0 % rate says why (omvänd skattskyldighet,
  // export, momsfri) with the treatment the write path derives; a seller
  // that is not VAT registered shows none (lib/invoices/editor/summary-vat).
  const summaryVatLines = buildSummaryVatLines({
    vatRegistered,
    groups: Array.from(vatByRate.entries()).map(([rate, group]) => ({ rate, ...group })),
    treatment: headerVatTreatment,
    registrationSale: registrationVat?.sale.purpose,
  })

  // ROT/RUT-avdrag live preview. Computed client-side for instant feedback;
  // the API recomputes server-side as the source of truth. Skipped for
  // non-invoice document types (proformas and delivery notes don't book
  // a deduction).
  const isSelfBilled = mode === 'self_billed'
  // ROT/RUT is an own-issued, B2C concept: never shown for a received self-bill.
  const isInvoiceDoc = watchDocumentType === 'invoice' && !isSelfBilled
  // Offert: no due date (an expiry instead), no payment box, never books.
  const isQuoteDoc = watchDocumentType === 'quote' && !isSelfBilled
  rotRutCompletenessAppliesRef.current = isInvoiceDoc
  // ROT, RUT and grön teknik are a private person's: the Avdrag column is
  // there for one, or for a row that already claims a deduction (an older
  // draft) so it can be seen and removed.
  const deductionsAvailable =
    !registrationVat && resolveDeductionsAvailable({ isInvoiceDoc, customerType: selectedCustomer?.customer_type })
  const showDeductionColumn =
    isInvoiceDoc && shouldShowDeductionColumn({ available: deductionsAvailable, items: watchItems ?? [] })
  const extraColumns = (showVatColumn ? 1 : 0) + (showDeductionColumn ? 1 : 0)
  const rowGridClass =
    extraColumns === 2 ? ROW_GRID_TWO_EXTRA : extraColumns === 1 ? ROW_GRID_ONE_EXTRA : ROW_GRID_BASE
  // The unit the Antal head leaves room for: the first product row's (one
  // invoice's rows mostly share a unit), else the entry row's "st".
  const headUnit = watchItems?.find((item) => item?.line_type !== 'text')?.unit?.trim() || 'st'

  // Pris inkl. moms (row menu): the price a row was typed at including VAT,
  // by the row's field id so it follows the row when rows move. The row
  // itself stores its à-pris excluding VAT as always; the typed price only
  // computes it (lib/invoices/editor/price-incl-vat.ts). Not for a received
  // självfaktura, whose VAT is the customer's document's, nor for a seller
  // that charges no VAT.
  const inclVatOffered = vatRegistered && !isSelfBilled
  const [inclVatPrices, setInclVatPrices] = useState<Map<string, InclVatEntry>>(() => new Map())
  // The rate a row is charged at, as Summering counts it.
  const defaultRowVatRate = vatRules?.rate || 25
  const rowVatRate = (item: { vat_rate?: number | null } | undefined) =>
    vatRegistered ? (item?.vat_rate ?? defaultRowVatRate) : 0
  // A typed price follows its row: a new rate computes the à-pris again, and
  // an à-pris changed some other way (its own cell, an article) empties it.
  // After every render, not on a list of what it reads: the form changes its
  // rows in place, so watchItems is the same array after a new rate or price
  // and the typed price would wait for the next added row. It settles at
  // once: a row that carries its typed price asks for nothing. A key pressed
  // between the render and this wins: an entry that is no longer the one read
  // here is left as it is.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (inclVatPrices.size === 0) return
    const steps: { fieldId: string; read: InclVatEntry; entry: InclVatEntry }[] = []
    for (let index = 0; index < fields.length; index++) {
      const fieldId = fields[index].id
      const entry = inclVatPrices.get(fieldId)
      if (!entry) continue
      const item = watchItems?.[index]
      const step = syncInclVatEntry(entry, {
        unitPrice: Number(item?.unit_price),
        vatRatePercent: vatRegistered ? (item?.vat_rate ?? defaultRowVatRate) : 0,
      })
      if (!step) continue
      if (step.kind === 'set') {
        adaptValue(`items.${index}.unit_price`, step.unitPrice, { shouldDirty: true, shouldValidate: true })
        steps.push({ fieldId, read: entry, entry: { ...entry, rate: step.rate } })
      } else {
        steps.push({ fieldId, read: entry, entry: { ...entry, text: '' } })
      }
    }
    if (steps.length === 0) return
    setInclVatPrices((prev) => {
      const live = steps.filter((step) => prev.get(step.fieldId) === step.read)
      if (live.length === 0) return prev
      const next = new Map(prev)
      for (const step of live) next.set(step.fieldId, step.entry)
      return next
    })
  })

  function toggleInclVatPrice(fieldId: string, index: number) {
    setInclVatPrices((prev) => {
      const next = new Map(prev)
      if (next.has(fieldId)) next.delete(fieldId)
      else next.set(fieldId, { text: '', rate: rowVatRate(watchItems?.[index]) })
      return next
    })
  }

  function emptyInclVatPrice(fieldId: string | undefined) {
    const entry = fieldId ? inclVatPrices.get(fieldId) : undefined
    if (fieldId && entry) setInclVatPrices((prev) => new Map(prev).set(fieldId, { ...entry, text: '' }))
  }

  function handleInclVatPriceChange(fieldId: string, index: number, text: string) {
    const rate = rowVatRate(watchItems?.[index])
    setInclVatPrices((prev) => new Map(prev).set(fieldId, { text, rate }))
    const price = parseInclVatPrice(text)
    if (price !== null) {
      setValue(`items.${index}.unit_price`, unitPriceFromInclVat(price, rate), { shouldDirty: true, shouldValidate: true })
      markPriceTyped(fieldId)
    }
  }

  // ROT/RUT yearly-ceiling context: what this customer has already been
  // granted in the invoice's calendar year (SEK), across issued invoices with
  // a deduction. Per customer, not per personnummer (the number is only ever
  // ciphertext here), and blind to other providers, so it feeds a warning,
  // never a block: the customer still owns their remaining headroom.
  const [priorYearDeductions, setPriorYearDeductions] = useState<PriorYearDeductions | null>(null)
  const invoiceYear = (watchInvoiceDate || '').slice(0, 4)
  useEffect(() => {
    if (!isInvoiceDoc || !company?.id || !watchCustomerId || !isFiscalYear(invoiceYear)) {
      setPriorYearDeductions(null)
      return
    }
    let cancelled = false
    // The ceiling follows the year the buyer PAID (Skatteverket attributes the
    // skattereduktion to the payment year), so paid invoices count by paid_at
    // and open ones by invoice_date. A customer has few deduction invoices, so
    // fetch them all (paginated: PostgREST caps plain selects) and pick the
    // year here rather than through a runtime-built OR filter.
    fetchAllRows<{
      id: string
      currency: string | null
      exchange_rate: number | null
      paid_at: string | null
      invoice_date: string
      invoice_items: Array<{ deduction_type: DeductionType | null; deduction_amount: number | null }> | null
    }>(({ from, to }) =>
      supabase
        .from('invoices')
        .select('id, currency, exchange_rate, paid_at, invoice_date, invoice_items(deduction_type, deduction_amount)')
        .eq('company_id', company.id)
        .eq('customer_id', watchCustomerId)
        .eq('document_type', 'invoice')
        .is('credited_invoice_id', null)
        .not('status', 'in', '(draft,cancelled,credited)')
        .gt('deduction_total', 0)
        .order('id')
        .range(from, to),
    )
      .then((data) => {
        if (cancelled) return
        // Grön teknik has its own ceiling: its own bucket, never ROT/RUT's.
        const totals: Required<PriorYearDeductions> = { rot: 0, rut: 0, gron_teknik: 0 }
        for (const inv of data) {
          if (initial?.id && inv.id === initial.id) continue
          if ((inv.paid_at ?? inv.invoice_date ?? '').slice(0, 4) !== invoiceYear) continue
          const isSek = !inv.currency || inv.currency === 'SEK'
          const rate = inv.exchange_rate
          if (!isSek && !(typeof rate === 'number' && rate > 0)) continue
          for (const it of inv.invoice_items ?? []) {
            if (!it.deduction_type || !it.deduction_amount) continue
            const sek = isSek ? roundOre(it.deduction_amount) : sekOfForeign(it.deduction_amount, rate as number)
            if (!(it.deduction_type in totals)) continue
            totals[it.deduction_type] += sek
          }
        }
        setPriorYearDeductions(totals)
      })
      .catch(() => {
        // A failed lookup must not leave a stale total from another customer or
        // year on screen; no prior context = per-invoice check only.
        if (!cancelled) setPriorYearDeductions(null)
      })
    return () => {
      cancelled = true
    }
    // supabase client is stable; initial?.id only changes with the invoice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInvoiceDoc, company?.id, watchCustomerId, invoiceYear, initial?.id])
  // What saving stores per row (computeLineDeductions, the write path's
  // rule): whole kronor per claim on a SEK invoice, so the deduction and
  // "Att betala" shown here are the ones the invoice gets.
  const deductionItems = isInvoiceDoc
    ? watchItems.map((item) => ({
        unit_price: item.unit_price || 0,
        quantity: item.quantity || 0,
        discount_percent: item.discount_percent,
        deduction_type: item.deduction_type,
        // Grön teknik's rate follows the installation type.
        work_type: item.work_type,
        // Same rate resolution as the VAT totals loop above: the deduction
        // base is the line total inkl. moms (HUSFL 6-9 §§).
        vat_rate: vatRegistered ? (item.vat_rate ?? (vatRules?.rate || 25)) : 0,
      }))
    : []
  // An amount that cannot be used leaves the full deduction in the figures and
  // its reason by the field; nothing is saved until it is corrected.
  const ownDeduction = typedOwnDeduction(watchOwnDeduction)
  const lineDeductions = computeLineDeductions(deductionItems, { currency: watchCurrency, ownAmount: ownDeduction })
  const deductionByKind = { rot: 0, rut: 0, gron_teknik: 0 }
  if (isInvoiceDoc) {
    watchItems.forEach((item, index) => {
      if (!item.deduction_type) return
      const amount = lineDeductions[index] ?? 0
      if (item.deduction_type === 'rot') deductionByKind.rot += amount
      else if (item.deduction_type === 'gron_teknik') deductionByKind.gron_teknik += amount
      else deductionByKind.rut += amount
    })
  }
  // (x + 0 is exact, so a ROT/RUT-only form sums exactly as before.)
  const deductionTotal =
    roundOre(deductionByKind.rot + deductionByKind.rut + deductionByKind.gron_teknik)
  // The kundkort's personnummer reaches this component as ciphertext (direct
  // table read) or as the masked display form (rows from the API), so the
  // editor can only know THAT the customer has one, never render it. Presence
  // is enough: the server falls back to it when the field is left empty, so
  // the field stops being required and the hint says where the number will
  // come from. The undecryptable placeholder is not presence.
  const customerHasPersonalNumber = Boolean(
    selectedCustomer?.personal_number &&
      selectedCustomer.personal_number !== UNDECRYPTABLE_PERSONAL_NUMBER_MASK,
  )
  // Same helper as the server validator (validateInvoice → deductionCapWarnings):
  // per-kind and shared yearly ceilings, on top of what this customer already
  // has this year. Statutory Swedish text (Skatteverket wording, stays Swedish
  // in both locales like the server warnings it mirrors).
  // Buyers who share the deduction each have a ceiling of their own, and the
  // prior-year sum above is the customer's, not theirs.
  // A draft moved to another customer keeps no number for a shared one
  // (buildInvoiceWriteData, customerChanged).
  const storedNumberIsCustomers =
    Boolean(initial?.deduction_personnummer_last4) && initial?.customer_id === watchCustomerId
  const sharedBuyers = isInvoiceDoc && isSharing(buyerRows)
    ? buyerFormState(
        buyerRows,
        watchItems.map((item, index) => {
          const net = computeLineNet(item.quantity || 0, item.unit_price || 0, item.discount_percent)
          return {
            line_type: item.line_type,
            deduction_type: item.deduction_type,
            work_type: item.work_type,
            line_total: net,
            vat_amount: computeLineVat(net, vatRegistered ? (item.vat_rate ?? (vatRules?.rate || 25)) : 0),
            deduction_amount: lineDeductions[index] ?? 0,
          }
        }),
        {
          customer: {
            name: selectedCustomer?.name ?? null,
            hasNumber: storedNumberIsCustomers || customerHasPersonalNumber,
          },
          kronor: isLedgerCurrency(watchCurrency),
        },
      )
    : null
  const capWarnings = !isInvoiceDoc || deductionTotal <= 0
    ? []
    : sharedBuyers
      ? sharedBuyers.capWarnings
      : deductionCapWarnings(deductionByKind, { currency: watchCurrency }, priorYearDeductions)
  // Any flagged row, not only rows with a positive amount yet: the payload
  // sanitizer and the server both key on deduction_type, so the card (with
  // the personnummer the server will demand) must appear on the same predicate.
  const hasAnyDeduction = deductionTotal > 0 || (isInvoiceDoc && watchItems.some((i) => Boolean(i.deduction_type)))
  const buyersOpen = hasAnyDeduction && sharedBuyers !== null && (!sharedBuyers.complete || sharedBuyers.problem !== null)
  const ownDeductionProblem =
    hasAnyDeduction && ownDeduction !== null
      ? ownDeductionIssue(deductionItems, { currency: watchCurrency, ownAmount: ownDeduction })
      : null
  const hasAnyRotLine = isInvoiceDoc && watchItems.some((i) => i.deduction_type === 'rot')
  // Grön teknik names the property like ROT does, and never shares the
  // invoice with ROT/RUT (the form refuses the mix).
  const hasAnyGronTeknikLine = isInvoiceDoc && watchItems.some((i) => i.deduction_type === 'gron_teknik')
  // A RUT schablontjänst deducts on half its price (IL 67 kap. 11 a §): say why.
  const hasAnyRutSchablonLine =
    isInvoiceDoc && watchItems.some((i) => i.deduction_type === 'rut' && laborCostShare('rut', i.work_type) < 1)
  // Öresavrundning live preview: same helper as the PDF/email, so the summary
  // shows exactly what the customer will see. Display-only; the saved invoice
  // keeps the exact öre.
  const { rounding: displayRounding, toPay: displayedToPay } = getAmountToPay(
    { total, currency: watchCurrency, ore_rounding: oreRounding, deduction_total: deductionTotal },
    null,
  )

  // Periodisering per rad: kräver faktureringsmetoden och en riktig faktura.
  // EU-/exportkunder bokas på 3308/3305 (omvänd skattskyldighet/export) och
  // kan inte periodiseras: ruta 39/40 ska spegla hela försäljningen.
  const customerBlocksAccrual =
    selectedCustomer?.customer_type === 'eu_business' ||
    selectedCustomer?.customer_type === 'non_eu_business'
  const canUseAccrual =
    isInvoiceDoc && accountingMethod === 'accrual' && !customerBlocksAccrual && !registrationVat

  function clearAccrual(index: number) {
    setValue(`items.${index}.accrual_period_start`, null, { shouldDirty: true })
    setValue(`items.${index}.accrual_period_end`, null, { shouldDirty: true })
    setValue(`items.${index}.accrual_balance_account`, null, { shouldDirty: true })
    setAccrualRows((prev) => {
      const next = new Set(prev)
      next.delete(index)
      return next
    })
  }

  function toggleAccrual(index: number) {
    if (watchItems[index]?.accrual_balance_account != null) {
      clearAccrual(index)
    } else {
      setAccrualRows((prev) => new Set(prev).add(index))
      setValue(`items.${index}.accrual_period_start`, watch('invoice_date') || '', { shouldDirty: true })
      setValue(`items.${index}.accrual_period_end`, '', { shouldDirty: true })
      setValue(
        `items.${index}.accrual_balance_account`,
        DEFAULT_DEFERRED_REVENUE_ACCOUNT,
        { shouldDirty: true },
      )
    }
  }

  // "Använd på alla rader": the other rows that can carry a periodisering
  // (not text, skattereduktion or zero rows) take this row's period and
  // account. Their strips stay shut; each row's badge shows the months.
  const acceptsAccrual = (item: FormData['items'][number] | undefined) =>
    item != null && invoiceLineAccrualRefusals(item).length === 0

  function applyAccrualToAllRows(sourceIndex: number, value: AccrualPanelValue) {
    for (const index of accrualCopyTargets(getValues('items'), sourceIndex, acceptsAccrual)) {
      setValue(`items.${index}.accrual_period_start`, value.start, { shouldDirty: true })
      setValue(`items.${index}.accrual_period_end`, value.end, { shouldDirty: true })
      setValue(`items.${index}.accrual_balance_account`, value.balanceAccount, { shouldDirty: true })
    }
  }

  // A row badge folds its option's strip open or shut; unlike the row menu
  // it never clears the value.
  function toggleStripOpen(
    setRows: React.Dispatch<React.SetStateAction<Set<number>>>,
    index: number,
  ) {
    setRows((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  // The account a row carries of its own. Under a VAT registration in another
  // country that is only one of the registration's, picked instead of the one
  // the row takes by itself; a Swedish one waits in the form, unused.
  function ownRowAccount(item: { vat_rate?: number | null; revenue_account?: string | null } | undefined) {
    return registrationVat
      ? shownRegistrationAccount(registrationVat.sale, item?.vat_rate ?? vatRatePlan.defaultRate, item?.revenue_account)
      : (item?.revenue_account ?? null)
  }

  // Open/close the optional per-line posting-account override. Closing clears
  // the value so the engine falls back to the VAT-rate-derived revenue account.
  // A Swedish account that waits under a registration stays: the row does not
  // show it, and has it again under the Swedish number.
  function toggleAccountOverride(index: number) {
    const own = ownRowAccount(watchItems[index])
    if (accountOverrideRows.has(index) || own !== null) {
      if (own !== null) setValue(`items.${index}.revenue_account`, null, { shouldDirty: true })
      setAccountOverrideRows((prev) => {
        const next = new Set(prev)
        next.delete(index)
        return next
      })
    } else {
      setAccountOverrideRows((prev) => new Set(prev).add(index))
    }
  }

  // Open/close the per-line discount (⋮ menu). Closing clears the value so
  // the row books at full price again.
  function toggleDiscount(index: number) {
    const isOpen = discountRows.has(index) || hasLineDiscount(watchItems[index]?.discount_percent)
    if (isOpen) {
      setValue(`items.${index}.discount_percent`, null, { shouldDirty: true, shouldValidate: true })
      setDiscountRows((prev) => {
        const next = new Set(prev)
        next.delete(index)
        return next
      })
    } else {
      setDiscountRows((prev) => new Set(prev).add(index))
      window.setTimeout(() => setFocus(`items.${index}.discount_percent`), 0)
    }
  }

  // "Visa bara belopp" (⋮ menu): the invoice prints the row's description
  // and amount only. Offered only on a row that already qualifies (one
  // unit, no discount, not a vara, not a kundorder row: canMarkAmountOnly),
  // so turning it on changes no amount; while it is on the quantity and the
  // discount are out of reach and the price field is the amount.
  function toggleAmountOnly(index: number) {
    const on = watchItems[index]?.amount_only !== true
    if (on) {
      setDiscountRows((prev) => {
        const next = new Set(prev)
        next.delete(index)
        return next
      })
    }
    setValue(`items.${index}.amount_only`, on, { shouldDirty: true })
  }

  // Open/close the optional per-item dimensions override (⋮ menu). Closing
  // clears the bag so the row falls back to the invoice's default_dimensions.
  function toggleItemDimensions(index: number) {
    const isOpen = dimensionOverrideRows.has(index) || hasDimensionValues(watchItems[index]?.dimensions)
    if (isOpen) {
      setValue(`items.${index}.dimensions`, null, { shouldDirty: true })
      setDimensionOverrideRows((prev) => {
        const next = new Set(prev)
        next.delete(index)
        return next
      })
    } else {
      setDimensionOverrideRows((prev) => new Set(prev).add(index))
    }
  }

  function updateItemDimension(index: number, dimNo: string, code: string | null) {
    const current = { ...(watchItems[index]?.dimensions ?? {}) }
    const trimmed = code?.trim()
    if (trimmed) current[dimNo] = trimmed
    else delete current[dimNo]
    setValue(
      `items.${index}.dimensions`,
      Object.keys(current).length > 0 ? current : null,
      { shouldDirty: true },
    )
    // Keep the sub-row open after the user clears the last value: it closes
    // only via the ⋮ menu (same lifecycle as the account override).
    setDimensionOverrideRows((prev) => (prev.has(index) ? prev : new Set(prev).add(index)))
  }

  function setDefaultDimension(dimNo: string, code: string | null) {
    setDefaultDims((prev) => {
      const next = { ...prev }
      const trimmed = code?.trim()
      if (trimmed) next[dimNo] = trimmed
      else delete next[dimNo]
      return next
    })
  }

  // Self-billing path: no review dialog, no PDF, no send: it arrives already
  // booked. POST straight to the dedicated endpoint and open the verifikat.
  // Body mapping lives in lib/invoices/editor-payload.ts (payload-parity
  // tested), together with the shared create/draft/edit body builder.
  async function handleSelfBilledSubmit(data: FormData) {
    setIsSubmitting(true)
    try {
      const response = await fetch('/api/invoices/self-billed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSelfBilledPayload(data)),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getErrorMessage(result, { context: 'invoice', statusCode: response.status }))
      }
      const registered = {
        title: ts('created_title'),
        description: ts('created_description', { number: data.external_invoice_number ?? '' }),
      }
      const invoiceHref = `/invoices/${result.data.id}`
      // From the Inkorg (PH 325): the document is the sale's verifikation
      // (BFL 5 kap. 6 §), put on the verifikat the registration posted, which
      // also takes it out of the Inkorg (lib/invoices/self-billed-document.ts,
      // the rule the Underlag upload follows too). Under kontantmetoden
      // nothing is posted yet and the document stays for the payment. A link
      // that fails leaves the invoice registered: the person adds the
      // document from the verifikat (Välj befintligt underlag).
      // Registered a moment ago, so no credit note stands against it.
      const journalEntryId = result.data ? selfBilledDocumentVoucherId(result.data, { creditNoteStands: false }) : null
      if (fromInbox && journalEntryId) {
        const linked = await fetch(`/api/documents/${encodeURIComponent(fromInbox.documentId)}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ journal_entry_id: journalEntryId, inbox_item_id: fromInbox.inboxItemId }),
        }).catch(() => null) // A request that fails is a link that failed: the toast below says so and how to add it.
        if (linked?.ok) {
          // The document has left the Inkorg: back there, where the next one
          // waits, with the way to the new invoice on the confirmation.
          toast({
            ...registered,
            action: (
              <ToastAction altText={ts('created_open_invoice')} asChild>
                <Link href={invoiceHref}>{ts('created_open_invoice')}</Link>
              </ToastAction>
            ),
          })
          // The list is read anew, without the document that left.
          forgetToBookRows()
          router.replace(INKORG_HREF)
          return
        }
        // The document still has to be added: on to the invoice, which leads to its verifikat.
        toast({
          title: ts('inbox_link_failed_title'),
          description: ts('inbox_link_failed_description'),
          variant: 'destructive',
        })
      } else {
        toast(registered)
      }
      router.replace(invoiceHref)
    } catch (error) {
      headerFailure.fail(`${ts('create_failed_title')}: ${getErrorMessage(error, { context: 'invoice' })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // Mottagen självfaktura: the two self-billing-only fields are optional in
  // the shared schema; enforce them here so the inline errors render under
  // the right inputs.
  async function submitSelfBilled(data: FormData) {
    let valid = true
    if (!data.external_invoice_number?.trim()) {
      setError('external_invoice_number', { message: ts('validation_external_number_required') })
      valid = false
    }
    if (!data.received_date) {
      setError('received_date', { message: ts('validation_received_date_required') })
      valid = false
    }
    for (const index of selfBilledQuantityRefusals(data.items)) {
      setError(`items.${index}.quantity`, { message: ts('validation_quantity_positive') })
      valid = false
    }
    if (!valid) return
    await handleSelfBilledSubmit(data)
  }

  // Every editor action starts here: the top-bar primary, its caret menu and
  // Cmd/Ctrl+Enter. The form is validated first; an invalid click moves focus
  // to the first missing field (onInvalidSubmit) instead of reading as dead.
  function requestIntent(intent: EditorIntent) {
    if (inFlight || !canWrite) return
    headerFailure.clear()
    // This press takes the place of a send that waits.
    queuedIntentRef.current = null
    // Nothing is saved, a draft neither, before the goods' destination is
    // answered: the customer's card alone would book them as services.
    if (goodsDestinationOpen) {
      setPane('form')
      setPaymentPanelOpen(false)
      // After the menu that chose the action has closed.
      window.setTimeout(() => focusStep({ kind: 'goods_destination' }), 0)
      return
    }
    // Nor before the buyers who share the deduction are filled in and hold
    // together: the reason is written by their fields.
    if (buyersOpen) {
      setPane('form')
      setPaymentPanelOpen(false)
      window.setTimeout(() => focusStep({ kind: 'buyers' }), 0)
      return
    }
    // Nor with an own ROT or RUT amount that cannot be used.
    if (ownDeductionProblem) {
      setPane('form')
      setPaymentPanelOpen(false)
      window.setTimeout(() => focusStep({ kind: 'deduction_amount' }), 0)
      return
    }
    // A statement the server refuses for this customer: say why before the
    // confirm, which would show the customer's own VAT. A saved edit that
    // leaves the statement to the stored row is the server's to judge.
    const statementRefusal =
      registrationRefusal?.code ??
      (carriedVatRules?.ok === false && !(intent.kind === 'save_changes' && vatStatementToSave === undefined)
        ? carriedVatRules.code
        : null)
    if (statementRefusal) {
      const saving = intent.kind === 'save_draft' || intent.kind === 'save_changes'
      headerFailure.fail(
        `${saving ? t('save_draft_failed_title') : tShell('toast_cannot_send_title')}: ${getErrorMessage({ error: { code: statementRefusal } }, { locale, context: 'invoice' })}`,
      )
      return
    }
    switch (intent.kind) {
      case 'save_changes':
        void handleSubmit(saveEdit, onInvalidSubmit)()
        return
      case 'save_draft':
        void handleSubmit(saveDraftData, onInvalidSubmit)()
        return
      case 'register_self_billed':
        void handleSubmit(submitSelfBilled, onInvalidSubmit)()
        return
      case 'send':
        // The pick sticks: the primary's face follows the chosen channel.
        if (!isEditMode) setChannelChoice(intent.channel)
        void handleSubmit((data) => prepareConfirm(data, intent), onInvalidSubmit)()
        return
      case 'create':
        void handleSubmit((data) => prepareConfirm(data, intent), onInvalidSubmit)()
        return
      case 'issue_paid': {
        // A periodiserad line cannot ride a cash verifikat (lib/invoices/paid-at-issue.ts).
        if (paidAtIssueBlockReason({ items: watchItems }) === 'periodisering') {
          headerFailure.fail(`${tShell('issue_paid_blocked_title')}: ${tShell('issue_paid_block_periodisering')}`)
          return
        }
        setPaidAccountChoice('')
        setPaidEmailReceipt(true)
        void handleSubmit((data) => prepareConfirm(data, intent), onInvalidSubmit)()
        return
      }
    }
  }

  async function prepareConfirm(data: FormData, intent: ConfirmIntent) {
    // A send books on the invoice date: one in a locked or closed period is
    // refused by the database, so the date is the thing to fix first (the
    // status line says why). A kontantfaktura books its payment on that date
    // in either method, so it meets the lock even where a send does not; the
    // status line does not name that lock, so the toast does.
    const issues = intent.kind === 'send' || intent.kind === 'issue_paid'
    const lock = intent.kind === 'issue_paid' ? paidDateLock : dateLock
    // The checks before the create numbers it, in the order the invoice page
    // asks them too (lib/invoices/editor/pre-issue-refusal.ts).
    const refusal = issues
      ? preIssueRefusal({
          documentType: data.document_type,
          dateLock: lock,
          settingsUnknown: partiesUnknown,
          refusalCode: sellerAndPartiesRefusal(!sellerVatMissing, partiesVerdict)?.code ?? null,
        })
      : null
    if (refusal?.kind === 'date_lock') {
      if (!dateLock) headerFailure.fail(`${tShell('issue_paid_blocked_title')}: ${tForm(`date_lock_${refusal.lock}`)}`)
      focusSettingsField('invoice_date')
      return
    }
    // The company's settings decide the checks below: until they have
    // loaded, nothing is issued (the create would number it first).
    if (refusal?.kind === 'settings_unknown') {
      headerFailure.fail(`${t('review_company_missing_title')}: ${t('review_company_missing_description')}`)
      return
    }
    // The send refuses a faktura without the seller's VAT number, or with a
    // missing name or address (crm#2080), and the create before it would
    // already have numbered it: stop here and say why (the status line
    // carries the fix).
    if (refusal?.kind === 'refused') {
      toast({
        title: tShell('toast_cannot_send_title'),
        description: getErrorMessage({ error: { code: refusal.code } }, { locale, context: 'invoice' }),
        variant: 'destructive',
      })
      return
    }
    // The confirm names the customer: a click while the customers list is
    // still loading (or failed to load) must say so rather than do nothing.
    if (!selectedCustomer) {
      headerFailure.fail(`${t('review_customer_missing_title')}: ${t('review_customer_missing_description')}`)
      return
    }
    queuedIntentRef.current = { intent, document: documentNowRef.current() }
    await resumeQueuedIntent()
  }

  // The intent that waits, while the document is the one it was pressed with.
  // For another document the person is told and presses send again, so the
  // confirm never opens for another invoice than the one they sent.
  function intentAsPressed(): ConfirmIntent | null {
    const queued = queuedIntentRef.current
    if (!queued) return null
    if (queued.document !== null && queued.document === documentNowRef.current()) return queued.intent
    queuedIntentRef.current = null
    // What the step in front of it said lies over the line that says this.
    dismiss()
    headerFailure.fail(tShell('changed_meanwhile'))
    return null
  }

  // The steps in front of the confirm, in order: payment details that print
  // for a faktura (added inline in the Betalning section, then the confirm
  // follows), the one-shot logo prompt on the company's very first invoice
  // (issue #520), so a fresh logo makes it onto the PDF that is sent, and the
  // next number. That one is read last: the payment details form can set it,
  // and somebody else can take it. The editor stays open during all of them.
  async function resumeQueuedIntent(done: { bankFor?: string; logo?: boolean } = {}) {
    const waiting = queuedIntentRef.current
    if (!intentAsPressed()) return
    // Payment details for another currency than the invoice has now: this send
    // was pressed for that one, and its own way to the confirm is under way.
    if (done.bankFor && done.bankFor !== getValues('currency')) return
    const documentType = getValues('document_type')
    if (!done.bankFor && paymentSummary?.payeeMissing && documentType === 'invoice') {
      openPayeeFix()
      return
    }
    if (!done.logo && !logoPromptDone && !isEditMode && hadZeroInvoices === true && !logoUrl) {
      setShowLogoPrompt(true)
      return
    }
    // Skip for delivery notes and for a draft that already holds its number.
    // Bounded: this blocks the confirm from opening, and a hung fetch must not
    // freeze the flow.
    let read: NextNumberPreview | null = null
    if (documentType !== 'delivery_note' && !(isEditMode && initial?.invoice_number)) {
      try {
        const r = await fetch(
          `/api/invoices/next-number?document_type=${encodeURIComponent(documentType)}`,
          { signal: AbortSignal.timeout(5000) },
        )
        if (r.ok) read = readNextNumberPreview(await r.json())
      } catch {
        // Preview is best-effort; the allocator at create time is the source of truth.
      }
    }
    // A newer press goes through the steps itself.
    if (queuedIntentRef.current !== waiting) return
    const intent = intentAsPressed()
    if (!intent) return
    if (read) {
      confirmReadsRef.current += 1
      setNumberPreview(read.preview)
      setSeriesContinuation(read.continuation)
    }
    queuedIntentRef.current = null
    setConfirmIntent(intent)
  }

  // A step in front of the confirm is done: what it saved is read again, and
  // the send that waited for it goes on. Until the confirm or the next step is
  // there the top bar is busy, as from the press. Bounded, as the number is: a
  // hung read must not freeze it.
  async function resumeAfterStep(done: { bankFor: string; logo?: boolean }, readAgain?: () => Promise<unknown>) {
    setIsResuming(queuedIntentRef.current !== null)
    try {
      if (readAgain) {
        await withTimeout(readAgain(), 5000).catch(() => {
          // Goes on without them: only this page shows them, the server reads its own.
        })
      }
      await resumeQueuedIntent(done)
    } finally {
      setIsResuming(false)
    }
  }

  // Missing payment details are fixed where they show, in the Betalning
  // section: the inline form when there are none, the panel when they exist
  // but are hidden. Members are told to ask an administrator there. A
  // foreign-currency invoice is fixed by choosing an account for its
  // currency, which the section offers instead: the inline form saves SEK
  // details only, so the send it let through failed again (crm#1273).
  function openPayeeFix() {
    setPane('form')
    if (paymentSummary?.storedAccountUsable && isCompanyAdmin && canWrite) {
      setPaymentPanelScope('all')
      setPaymentPanelOpen(true)
      return
    }
    if (isCompanyAdmin && canWrite && !foreignChoice) setAddingPayee(true)
    window.setTimeout(() => {
      document.getElementById('invoice-editor-payment')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 0)
  }

  // A foreign-currency invoice with no account chosen for its currency
  // (crm#1273). An administrator makes the picked account the currency's
  // default, printing the IBAN its bank connection knows when it prints none
  // yet, so later invoices in that currency have it too. Anyone else picks
  // an account that already prints an IBAN for this invoice alone.
  async function chooseForeignPayee(cashAccountId: string) {
    const currency = watchCurrency as Currency
    const candidate = foreignChoice?.options.find((option) => option.id === cashAccountId)
    if (!candidate) return
    setChoosingForeignPayee(true)
    try {
      if (isCompanyAdmin && canWrite) {
        await chooseForeignInvoicePayee({ currency, cashAccountId, bankIban: candidate.bankIban, locale })
        toast({
          title: tPay('foreign_chosen_title', { currency }),
          description: tPay('foreign_chosen_description', { account: candidate.label, currency }),
        })
        await resumeAfterStep({ bankFor: currency }, async () => {
          const fresh = await fetch('/api/cash-accounts/payee-defaults').then((res) => (res.ok ? res.json() : null))
          if (fresh?.data) setPayeeState(fresh.data)
          await refetchCompanySettings()
          await invalidateReferenceData(['ref:cash-accounts', 'company_settings'])
          setPreviewRefreshKey((key) => key + 1)
        })
      } else {
        adaptValue('payment_cash_account_id', cashAccountId, { shouldDirty: true })
        await resumeAfterStep({ bankFor: currency })
      }
    } catch (err) {
      toast({ title: tPay('foreign_choose_failed'), description: getErrorMessage(err, { locale }), variant: 'destructive' })
    } finally {
      setChoosingForeignPayee(false)
    }
  }

  async function handleBankSetupComplete() {
    setAddingPayee(false)
    // The form can have set the next number: the one read before it no longer holds.
    setNumberPreview(null)
    setSeriesContinuation(null)
    setNumberReads((reads) => reads + 1)
    await resumeAfterStep({ bankFor: watchCurrency }, async () => {
      await refetchCompanySettings()
      setPreviewRefreshKey((key) => key + 1)
    })
  }

  // A company setting changed in the payment panel: patch the cached row so
  // the summary follows at once, and re-render the preview from the server.
  function handleSettingsSaved(updates: Partial<CompanySettingsRow>) {
    patchCompanySettings(updates)
    setPreviewRefreshKey((key) => key + 1)
  }

  function getDocLabel(type: InvoiceDocumentType): string {
    if (type === 'proforma') return t('doc_label_proforma')
    if (type === 'delivery_note') return t('doc_label_delivery_note')
    if (type === 'quote') return t('doc_label_quote')
    return t('doc_label_invoice')
  }

  function handleLogoPromptClose() {
    setShowLogoPrompt(false)
    setLogoPromptDone(true)
    setPreviewRefreshKey((key) => key + 1)
    void resumeAfterStep({ bankFor: getValues('currency'), logo: true })
  }

  // "Skapa utan att skicka": the numbered document, nothing sent (what
  // "Granska & skapa" did). The detail page sends it later.
  async function createWithoutSending(data: FormData) {
    setConfirmFailure(null)
    setIsSubmitting(true)

    // Shared body builder (lib/invoices/editor-payload.ts): dimension pruning,
    // ROT/RUT privacy strip, self-billing-carrier removal and the always-sent
    // ore_rounding / default_dimensions all live there, pinned by parity tests.
    const sanitizedPayload = buildInvoiceWritePayload(withQuoteValidity(data), {
      oreRounding,
      defaultDims,
      vatStatement,
      emailText: emailTextToSave,
    })

    try {
      const response = await fetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sanitizedPayload),
      })

      const result = await response.json()

      if (!response.ok) {
        throw new Error(getErrorMessage(result, { context: 'invoice', statusCode: response.status }))
      }

      const docLabel = getDocLabel(watchDocumentType)
      toast({
        title: t('doc_created_title', { docLabel }),
        description: t('doc_created_description', { docLabel, number: result.data.invoice_number }),
      })

      setConfirmIntent(null)
      router.replace(`/invoices/${result.data.id}`)
    } catch (error) {
      // Nothing was saved: the confirm stays open and says why.
      setConfirmFailure(`${t('create_invoice_failed_title')}: ${getErrorMessage(error, { context: 'invoice' })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // Confirm on a send: persist the form (create, or PATCH the draft), then
  // send it, mark it sent or hand it to Peppol
  // (lib/invoices/editor/send-sequence.ts). "Jag skickar själv" lands on the
  // detail page with ?download=1, which downloads the archived, numbered PDF
  // the customer is to get.
  async function sendFromEditor(data: FormData, channel: EditorChannel, paidAtIssue: { account_number: string } | null = null) {
    setConfirmFailure(null)
    setIsSubmitting(true)
    try {
      const result = await persistAndSend({
        paidAtIssue,
        mode: isEditMode ? 'edit' : 'create',
        invoiceId: initial?.id ?? null,
        invoiceNumber: initial?.invoice_number ?? null,
        documentType: data.document_type,
        payload: buildInvoiceWritePayload(withQuoteValidity(data), {
          oreRounding,
          defaultDims,
          vatStatement,
          openedWithPaymentLink: initial?.payment_link_url ?? '',
          emailText: emailTextToSave,
        }),
        channel,
        // A saved draft attaches its files at once (the confirm's section
        // targets it); only a new document's files wait for the save.
        attachmentDocumentIds:
          (channel === 'email' || channel === 'peppol') && !paidAtIssue && !isEditMode
            ? stagedAttachments.map((file) => file.document_id)
            : undefined,
        email:
          channel === 'email'
            ? {
                additional_cc: isCompanyAdmin ? extraCc : undefined,
                email_subject: emailOverride?.subject,
                email_body: emailOverride?.body,
              }
            : undefined,
      })

      if (!result.ok) {
        const description = getErrorMessage(result.error ?? new Error(`HTTP ${result.status}`), {
          locale,
          context: 'invoice',
          statusCode: result.status || undefined,
        })
        if (result.invoiceId) {
          // The document exists now: a retry from here would create a second
          // one, so the detail page takes over.
          // No clear answer from the mail provider: the customer may have it
          // already, so the toast never offers to send it from there.
          const unclear = isUnconfirmedSend(result.error)
          // Booked already, or issued with its books unread: the refusal says
          // what to do, and sending it from there is not it.
          const code = (result.error as { error?: { code?: unknown } } | null)?.error?.code
          const booksFirst = code === 'VOUCHER_POSTED_NOT_LINKED' || code === 'INVOICE_MARK_SENT_BOOKING_UNREAD'
          toast({
            title: tShell(unclear ? 'toast_send_unclear_title' : 'toast_saved_not_sent_title'),
            description: unclear || booksFirst ? description : tShell('toast_saved_not_sent', { error: description }),
            variant: 'destructive',
          })
          setConfirmIntent(null)
          router.replace(`/invoices/${result.invoiceId}`)
          return
        }
        // Nothing was saved: the confirm stays open and says why.
        setConfirmFailure(`${isEditMode ? t('update_failed_title') : t('create_invoice_failed_title')}: ${description}`)
        setIsSubmitting(false)
        return
      }

      if (paidAtIssue) {
        // Kontantfaktura: issued paid and booked; the receipt was mailed or
        // is downloaded on the detail page.
        toast({
          title: tShell('toast_paid_title'),
          description: result.receiptUnclear
            ? tShell('toast_paid_receipt_unclear')
            : result.receiptFailed
              ? tShell('toast_paid_receipt_failed')
              : result.partial
                ? tSend('mark_partial_success')
                : channel === 'email'
                  ? tShell('toast_paid_emailed')
                  : undefined,
          ...(result.receiptFailed || result.receiptUnclear || result.partial ? { variant: 'destructive' as const } : {}),
        })
        setConfirmIntent(null)
        router.replace(
          channel === 'manual' && !result.partial
            ? `/invoices/${result.invoiceId}?download=1`
            : `/invoices/${result.invoiceId}`,
        )
        return
      }

      const booked = booksOnIssue && !result.partial
      const marked = channel === 'manual'
      toast({
        title: tShell(
          marked
            ? booked ? 'toast_marked_book_title' : 'toast_marked_title'
            : booked ? 'toast_sent_book_title' : 'toast_sent_title',
        ),
        description: result.partial
          ? marked
            ? tSend('mark_partial_success')
            : tSend('partial_success', { message: result.message ?? tShell('toast_sent_title') })
          : channel === 'email'
            ? result.message ?? undefined
            : isMailboxChannel(channel)
              ? tShell('toast_sent_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[channel] })
              : undefined,
        ...(result.partial ? { variant: 'destructive' as const } : {}),
      })
      setConfirmIntent(null)
      // isSubmitting stays on: the editor is leaving, and a second click must
      // not send twice.
      router.replace(
        marked && !result.partial
          ? `/invoices/${result.invoiceId}?download=1`
          : `/invoices/${result.invoiceId}`,
      )
    } catch (error) {
      // persistAndSend reports every failed request in its result; this is
      // for anything else (building the body), so the confirm never stays
      // busy with Avbryt disabled.
      setConfirmFailure(
        `${isEditMode ? t('update_failed_title') : t('create_invoice_failed_title')}: ${getErrorMessage(error, { locale, context: 'invoice' })}`,
      )
      setIsSubmitting(false)
    }
  }

  // A failed Zod validation must never read as a dead button (the primary is
  // enabled pre-click for writable users), so an invalid click routes focus
  // to the first missing field, in the same order as the next-step line,
  // which announces the problem via its aria-live region. Server-side
  // failures keep their toasts: this replaces the client-side validation
  // toast only.
  function focusSettingsField(
    name: 'invoice_date' | 'due_date' | 'valid_until' | 'received_date' | 'payment_link_url' | 'delivery_date' | 'currency',
  ) {
    setPane('form')
    // In self-billed mode the three dates render uncollapsed next to the
    // external number: focus directly, no panel to expand.
    if (isSelfBilled && (name === 'invoice_date' || name === 'due_date' || name === 'received_date')) {
      setFocus(name)
      return
    }
    // The payment link is this invoice's own, in the payment panel.
    if (name === 'payment_link_url') {
      setPaymentPanelScope('this')
      setPaymentPanelOpen(true)
      window.setTimeout(() => setFocus(name), 60)
      return
    }
    // The field lives in the folded Detaljer section: open it first, focus
    // once the fields are mounted.
    setPaymentPanelOpen(false)
    setDetailsOpen(true)
    if (name === 'delivery_date') setDeliveryOpen(true)
    window.setTimeout(() => {
      if (name === 'currency') {
        document.querySelector<HTMLElement>('#invoice-editor-details [data-field="currency"]')?.focus()
        return
      }
      setFocus(name)
    }, 60)
  }

  // A Detaljer chip opens the fields at its own field.
  function handleDetailsChip(kind: DetailsChip['kind']) {
    switch (kind) {
      case 'invoice_date':
        focusSettingsField('invoice_date')
        return
      case 'due':
        focusSettingsField('due_date')
        return
      case 'valid_until':
        focusSettingsField('valid_until')
        return
      case 'currency':
        focusSettingsField('currency')
        return
      case 'language':
        setDetailsOpen(true)
        return
      case 'dimensions':
        setDetailsOpen(true)
        setDefaultDimsOpen(true)
        return
    }
  }

  function scrollRowIntoView(index: number) {
    document
      .getElementById(`invoice-editor-row-${index}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  function focusStep(step: NextStep) {
    switch (step.kind) {
      case 'customer':
        customerTriggerRef.current?.focus()
        break
      case 'goods_destination':
        document.getElementById(GOODS_DESTINATION_ID)?.focus()
        break
      case 'invoice_date':
      case 'received_date':
        focusSettingsField(step.kind)
        break
      case 'due_date':
        // A quote's date row is "Giltig till": the step reuses the due kind.
        focusSettingsField(isQuoteDoc ? 'valid_until' : 'due_date')
        break
      case 'rows_empty':
        entryInputRef.current?.focus()
        break
      case 'row_incomplete':
        // The unit picker's trigger carries the field ref, so every cell is
        // reachable through setFocus.
        setFocus(`items.${step.index}.${step.field}`)
        break
      case 'payment_link':
        focusSettingsField('payment_link_url')
        break
      case 'personnummer':
        setPaymentPanelOpen(false)
        window.setTimeout(() => setFocus('deduction_personnummer'), 0)
        break
      case 'buyers':
        setPaymentPanelOpen(false)
        window.setTimeout(() => document.getElementById(buyerNameFieldId(0))?.focus(), 0)
        break
      case 'deduction_amount':
        setPaymentPanelOpen(false)
        window.setTimeout(() => setFocus('deduction_amount'), 0)
        break
      case 'housing':
        setPaymentPanelOpen(false)
        window.setTimeout(() => setFocus('deduction_housing_designation'), 0)
        break
      case 'external_number':
        setFocus('external_invoice_number')
        break
      case 'ready':
        break
    }
  }

  function onInvalidSubmit(errs: FieldErrors<FormData>) {
    if (nextStep.kind !== 'ready') {
      focusStep(nextStep)
      return
    }
    // Field-adjacent problems the coarse next-step model does not cover
    // (accrual period, posting-account format): route by error order.
    const itemErrs = errs.items
    if (Array.isArray(itemErrs)) {
      for (let i = 0; i < itemErrs.length; i++) {
        const rowErr = itemErrs[i]
        if (!rowErr) continue
        for (const field of ['description', 'quantity', 'unit', 'unit_price'] as const) {
          if (rowErr[field]) {
            setFocus(`items.${i}.${field}`)
            return
          }
        }
        // A deduction row's arbetstyp and timmar live in the Skattereduktion
        // section, not on the row.
        if (rowErr.labor_hours) {
          setFocus(`items.${i}.labor_hours`)
          return
        }
        if (rowErr.work_type || rowErr.deduction_type) {
          document
            .getElementById(`invoice-editor-deduction-${i}`)
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          return
        }
        scrollRowIntoView(i)
        return
      }
    }
    if (errs.payment_link_url) {
      focusSettingsField('payment_link_url')
      return
    }
    if (errs.customer_id) customerTriggerRef.current?.focus()
    else if (errs.invoice_date) focusSettingsField('invoice_date')
    else if (errs.valid_until) focusSettingsField('valid_until')
    else if (errs.due_date) focusSettingsField('due_date')
  }

  // "Spara som utkast": save an unnumbered draft (save_as_draft) without the
  // review dialog. The invoice gets no F-number and fires no invoice.created
  // until the user opens it and clicks "Granska & skapa" (finalize). Same
  // ROT/RUT privacy sanitization as handleConfirm.
  async function saveDraftData(data: FormData) {
    setIsSavingDraft(true)

    const payload = buildInvoiceWritePayload(withQuoteValidity(data), {
      saveAsDraft: true,
      oreRounding,
      defaultDims,
      vatStatement,
      emailText: emailTextToSave,
    })

    try {
      const response = await fetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getErrorMessage(result, { context: 'invoice', statusCode: response.status }))
      }
      toast({
        title: t('toast_draft_saved_title'),
        description: t('toast_draft_saved_description'),
      })
      // replace (here and in every post-save navigation): the editor page must
      // drop out of history, or the detail page's back arrow reopens a fresh
      // editor instead of returning to the list (issue #1053).
      router.replace(`/invoices/${result.data.id}`)
    } catch (error) {
      headerFailure.fail(`${t('save_draft_failed_title')}: ${getErrorMessage(error, { context: 'invoice' })}`)
    } finally {
      setIsSavingDraft(false)
    }
  }

  // Edit mode: PATCH the existing draft (header + items). Same ROT/RUT privacy
  // sanitization as create: personal-data fields only ride along when a
  // deduction is actually claimed. No review dialog, no number allocation, no
  // send/logo prompt; on success go back to the invoice detail page.
  async function saveEdit(data: FormData) {
    if (!initial) return
    setIsSubmitting(true)

    const payload = buildInvoiceWritePayload(withQuoteValidity(data), {
      oreRounding,
      defaultDims,
      vatStatement: vatStatementToSave,
      openedWithPaymentLink: initial.payment_link_url ?? '',
      emailText: emailTextToSave,
    })

    try {
      const response = await fetch(`/api/invoices/${initial.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(getErrorMessage(result, { context: 'invoice', statusCode: response.status }))
      }
      toast({
        title: t('toast_draft_updated_title'),
        description: t('toast_draft_updated_description'),
      })
      router.replace(`/invoices/${initial.id}`)
    } catch (error) {
      headerFailure.fail(`${t('update_failed_title')}: ${getErrorMessage(error, { context: 'invoice' })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // The document's own label (Faktura, Offert, ...): the edit title, the
  // first preview tab and the document-type switch.
  const docTypeLabel =
    watchDocumentType === 'proforma'
      ? t('doctype_proforma')
      : watchDocumentType === 'delivery_note'
        ? t('doctype_delivery_note')
        : watchDocumentType === 'quote'
          ? t('doctype_quote')
          : t('doctype_invoice')
  // The top bar's title doubles as the document-type switch, so it names the
  // type: "Ny offert" while creating, "Offert" when editing a saved draft
  // (the meta line says it is a draft).
  const titleText = isSelfBilled
    ? ts('title')
    : isEditMode
      ? docTypeLabel
      : watchDocumentType === 'proforma'
        ? t('title_proforma')
        : watchDocumentType === 'delivery_note'
          ? t('title_delivery_note')
          : watchDocumentType === 'quote'
            ? t('title_quote')
            : t('title_invoice')

  // Derived snabbflöde state: entry-row suggestions, the Förval chip line and
  // the single next-step line (components/invoices/invoice-editor-flow.ts).
  const entryMatches = filterArticleSuggestions(articles, entryQuery)
  const productRowCount = (watchItems ?? []).filter((i) => i?.line_type !== 'text').length
  const paymentLinkMode: 'auto' | 'manual' | null =
    watchDocumentType === 'invoice' && !isSelfBilled
      ? watchPaymentLinkUrl?.trim()
        ? 'manual'
        : stripeConnected && paymentLinksEnabled && (watchPaymentLinkAuto ?? true)
          ? 'auto'
          : null
      : null

  const nextStep = deriveNextStep({
    isSelfBilled,
    customerSelected: Boolean(watchCustomerId),
    goodsDestinationOpen,
    invoiceDate: watchInvoiceDate || '',
    dueDate: (isQuoteDoc ? watchValidUntil : watchDueDate) || '',
    receivedDate: watchReceivedDate || '',
    externalInvoiceNumber: watchExternalNumber || '',
    items: watchItems ?? [],
    paymentLinkInvalid: Boolean(errors.payment_link_url),
    requiresPersonnummer:
      hasAnyDeduction &&
      !sharedBuyers &&
      !(initial?.deduction_personnummer_last4 || customerHasPersonalNumber || buyerRows[0]?.id),
    personnummer: watchPersonnummer || '',
    buyersOpen,
    ownDeductionOpen: ownDeductionProblem !== null,
    // Gated on the claimed amount to match the claim card's mount condition
    // (hasAnyDeduction): a ROT-flagged line with a zero amount renders no
    // card, so the housing field the next-step link would focus does not
    // exist yet.
    requiresHousing: deriveRequiresHousing({
      hasRotLine: hasAnyRotLine,
      hasGronTeknikLine: hasAnyGronTeknikLine,
      deductionTotal,
    }),
    housingDesignation: watchHousingDesignation || '',
  })

  const nextStepLabels: Record<Exclude<NextStep['kind'], 'ready' | 'row_incomplete'>, string> = {
    customer: t('next_step_customer'),
    goods_destination: t('next_step_goods_destination'),
    invoice_date: t('next_step_invoice_date'),
    due_date: isQuoteDoc ? t('next_step_valid_until') : t('next_step_due_date'),
    rows_empty: t('next_step_add_row'),
    payment_link: t('next_step_payment_link'),
    personnummer: t('next_step_personnummer'),
    buyers: t('next_step_buyers'),
    deduction_amount: t('next_step_deduction_amount'),
    housing: t('next_step_housing'),
    external_number: t('next_step_external_number'),
    received_date: t('next_step_received_date'),
  }
  // The way out of what the VAT registration refuses, where the form has one.
  function registrationWayOut(refusal: { code: string; details?: Record<string, unknown> }) {
    switch (refusal.code) {
      case 'INVOICE_VAT_REGISTRATION_BUYER_VAT_NUMBER':
        return canWrite && selectedCustomer
          ? { label: tForm('edit_customer'), onClick: () => setIsEditCustomerOpen(true) }
          : undefined
      case 'INVOICE_VAT_REGISTRATION_CURRENCY':
        return registrationCurrency
          ? {
              label: tForm('registration_use_currency', { currency: registrationCurrency }),
              onClick: () => handleCurrencyChange(registrationCurrency),
            }
          : undefined
      case 'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING':
      case 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE':
        // The invoicer role has no settings page.
        return isInvoicer ? undefined : { label: tForm('registration_open'), href: '/settings/tax' }
      default: {
        // The row's own menu no longer offers what the registration cannot
        // hold, so the line that says so takes it off the rows.
        const problem = registrationRowProblem(refusal)
        return problem
          ? {
              label: tForm(`registration_row_${problem.reason}_remove`),
              onClick: () => problem.rows.forEach((row) => registrationRowReset[problem.reason](row - 1)),
            }
          : undefined
      }
    }
  }
  const registrationRowReset: Record<RegistrationRowProblem['reason'], (index: number) => void> = {
    deduction: (index) => setRowDeduction(index, null),
    accrual: clearAccrual,
    account: (index) => setValue(`items.${index}.revenue_account`, null, { shouldDirty: true }),
  }
  const registrationCurrency = currencies.find((each) => each === registrationVat?.registration.currency)
  function registrationProblemText(refusal: { code: string; details?: Record<string, unknown> }) {
    if (registrationVat && refusal.code === 'INVOICE_VAT_REGISTRATION_CURRENCY') {
      return tForm(registrationCurrency ? 'registration_currency_needed' : 'registration_currency_unavailable', {
        currency: registrationVat.registration.currency,
      })
    }
    const problem = registrationRowProblem(refusal)
    if (problem) {
      const rows = new Intl.ListFormat(locale, { type: 'conjunction' }).format(problem.rows.map(String))
      return tForm(`registration_row_${problem.reason}`, { rows })
    }
    return getErrorMessage({ error: { code: refusal.code } }, { locale, context: 'invoice' })
  }
  const registrationAttention = registrationRefusal && {
    text: registrationProblemText(registrationRefusal),
    action: registrationWayOut(registrationRefusal),
  }
  const registrationNote =
    registrationVat && selectedCustomer
      ? explainRegistrationVat(selectedCustomer, registrationVat.sale, registrationVat.choice.delivery_country)[0]
      : undefined
  const registrationsApply = documentCarriesVat && !storedOutsideScope
  const registrationsOffered = registrationsApply ? offeredRegistrations(vatRegistrations, registrationChoice) : []

  const itemsRootError = errors.items as unknown as
    | { root?: { message?: string }; message?: string }
    | undefined
  const itemsRootMsg =
    itemsRootError?.root?.message ??
    (typeof itemsRootError?.message === 'string' ? itemsRootError.message : undefined)

  const inFlight = isSubmitting || isSavingDraft || isFormSubmitting || isResuming

  // ===== One screen: channel, primary, live preview, status line =========
  // Pure rules in lib/invoices/editor/*, pinned by unit tests.
  const booksOnIssue = resolveBooksOnIssue(watchDocumentType, {
    accountingMethod,
    deferInvoiceBooking: companySettings?.defer_invoice_booking === true,
    vatTreatment: headerVatTreatment,
  })
  const channelContext: ChannelContext = {
    documentType: watchDocumentType,
    canEmail: hasEmailSend,
    isSandbox,
    customerSelected: Boolean(selectedCustomer),
    customerEmail: selectedCustomer?.email ?? null,
    // Peppol: a SEK faktura to a customer with a Peppol id (0007 and the
    // organisationsnummer), where the company sends e-fakturor.
    peppol: resolvePeppolChannel({
      sending: peppolSending,
      documentType: watchDocumentType,
      isCreditNote: isCreditNoteDocument(initial ?? {}),
      currency: watchCurrency,
      customer: selectedCustomer,
      registeredAbroad: registrationVat !== null,
    }),
    // Kivra, Billo: a plain SEK faktura to a customer the mailbox can be
    // addressed to, where the company sends through the provider.
    mailboxReady: resolveMailboxReady({
      activeProviders: mailboxProviders,
      documentType: watchDocumentType,
      isCreditNote: isCreditNoteDocument(initial ?? {}),
      currency: watchCurrency,
      customer: selectedCustomer,
    }),
  }
  const channelOptions = resolveChannelOptions(channelContext)
  // The customer's own way (Skickas som), then the company's saved send order,
  // picks the default channel; neither set = today's default.
  const channel = resolveEffectiveChannel(
    channelChoice,
    channelContext,
    sendOrderForCustomer(selectedCustomer?.invoice_send_way, companySettings?.invoice_send_order),
  )
  // The Mejl tab is off, with the reason, whenever this send emails nothing.
  const emailTabBlock = emailPreviewBlock(channel, channelOptions)
  const emailDisabledReason =
    emailTabBlock === null
      ? null
      : emailTabBlock === 'manual'
        ? tShell('email_unavailable_manual')
        : emailTabBlock === 'peppol'
          ? tShell('email_unavailable_peppol')
          : emailTabBlock === 'kivra' || emailTabBlock === 'billo'
            ? tShell('email_unavailable_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[emailTabBlock] })
            : tShell(CHANNEL_BLOCK_KEYS[emailTabBlock])
  const editorMode = isEditMode ? 'edit' : 'create'
  const primaryContext = { mode: editorMode, isSelfBilled, documentType: watchDocumentType, channel, booksOnIssue } as const
  const primaryAction = resolvePrimaryAction(primaryContext)
  const editorMenu = resolveEditorMenu({ ...primaryContext, channelOptions })

  // This send's extra copies (Mejl tab, owner/admin), validated like the
  // send dialog does before the server sees them.
  const extraCc = parseInvoiceRecipientText(extraCcText)
  const invalidExtraCc = extraCc.find((address) => !EMAIL_PATTERN.test(address)) ?? null
  const extraCcError = invalidExtraCc ? tShell('email_copy_invalid', { address: invalidExtraCc }) : null

  // The live previews render what the write path would save: the same form
  // values through the same body builder (lib/invoices/editor/preview-request).
  const formValues = watch()
  const printedNumber = (isEditMode ? initial?.invoice_number : null) ?? numberPreview
  // The preview states omvänd betalningsskyldighet only once the server would
  // accept it (the buyer's VAT number is on the card), so a missing number
  // shows as the checkbox's notice, not as a failed preview.
  // Under a VAT registration in another country it waits until the invoice
  // holds: without it the preview would be a Swedish invoice.
  const previewRequest =
    isSelfBilled || (registrationVat && (goodsDestinationOpen || registrationRefusal))
      ? null
      : buildEditorPreviewRequest(formValues, {
          oreRounding,
          defaultDims,
          invoiceNumber: printedNumber ?? null,
          vatStatement: outsideScopeOn
            ? OUTSIDE_SCOPE
            : registrationVat || domesticReverseChargeRules?.ok || carriedVatRules?.ok
              ? vatStatement
              : undefined,
          lateInterestInvoice: initial?.is_late_interest_invoice === true,
        })
  const previewBody = previewRequest ? JSON.stringify(previewRequest) : null
  const emailRequestBody = previewRequest
    ? JSON.stringify({
        ...previewRequest,
        email_subject: emailOverride?.subject ?? null,
        email_body: emailOverride?.body ?? null,
      })
    : null
  const pdf = useInvoicePdfPreview(previewBody, previewRefreshKey)
  // What the last good render's exchange rate is for.
  const renderedRateKey = useMemo(() => previewRateKeyOfBody(pdf.renderedBody), [pdf.renderedBody])
  const preliminaryNumber =
    !isSelfBilled && watchDocumentType !== 'delivery_note' && !(isEditMode && initial?.invoice_number)
      ? numberPreview
      : null

  // ===== Form sections (lib/invoices/editor/details, rows, payment-summary) =
  const todayIso = todayIsoStockholm()
  // The document's language follows the customer card (there is no
  // per-invoice language): English drops the OCR row and relabels the PDF.
  const documentLanguage: DocumentLanguage = documentLanguageOf(selectedCustomer)
  // The invoice date against the lock date and the fiscal periods, only where
  // sending books on it (a faktura under faktureringsmetoden).
  // A kontantfaktura books its cash verifikat on the invoice date in either
  // accounting method (lib/invoices/paid-at-issue.ts), so its date meets the
  // locks even where a sent invoice books nothing at issue (kontantmetoden,
  // deferred booking): paidDateLock. dateLock is the lock a send meets.
  const paidDateLock = !isSelfBilled
    ? invoiceDateLock({
        date: watchInvoiceDate,
        lockedThrough: companySettings?.bookkeeping_locked_through,
        periods: fiscalPeriods,
      })
    : null
  const dateLock = booksOnIssue ? paidDateLock : null
  // The same date against the filed momsdeklarationer: an open date in a
  // filed period books, and the declaration then needs correcting. Said
  // beside the date, where it can still be changed.
  const filedVatAsked = useFiledVatPeriod(watchInvoiceDate, !isSelfBilled && booksOnIssue)
  const dateFiledVat = dateLock ? null : filedVatAsked
  // A momsregistrerad company without its VAT number cannot send a faktura
  // (ML 17 kap. 24 §; the send route refuses it after the create has numbered
  // it), so the editor says so before the confirm instead.
  const sellerVatMissing =
    !isSelfBilled &&
    companySettings !== null &&
    !hasRequiredSellerVatNumber(companySettings, {
      document_type: watchDocumentType,
      credited_invoice_id: null,
      seller_vat_number: registrationVat?.registration.vat_number ?? null,
    })
  // The seller's and the buyer's name and address (crm#2080): the answer the
  // send's issuable will give, said before the confirm. A foreign total is
  // measured at the preview's rate only while that render was for this
  // currency and date (a stale rate leaves the total unknown); the lines say
  // whether a sale to a private person is construction work and whether a
  // domestic sale is exempt.
  const partiesVerdict =
    !isSelfBilled && companySettings !== null
      ? invoicePartiesVerdict(
          {
            credited_invoice_id: null,
            document_type: watchDocumentType,
            total,
            currency: watchCurrency,
            vat_treatment: headerVatTreatment,
            exchange_rate:
              renderedRateKey !== null && renderedRateKey === previewRateKey(previewRequest) ? pdf.exchangeRate : null,
            items: watchItems,
          },
          selectedCustomer,
          companySettings,
        )
      : 'ok'
  // Until the company's settings have loaded the rule cannot be read, so a
  // send or a kontantfaktura waits for them: the create before the send would
  // otherwise number an invoice the send then refuses.
  const partiesUnknown = !isSelfBilled && companySettings === null
  const detailsReasons = resolveDetailsExpansion({
    documentType: watchDocumentType,
    isSelfBilled,
    currency: watchCurrency,
    language: documentLanguage,
    customerType: selectedCustomer?.customer_type,
    invoiceDate: watchInvoiceDate || '',
    deliveryDate: watchDeliveryDate || '',
    validUntil: watchValidUntil || '',
    dateLock,
    dateFiledVat: !!dateFiledVat,
  })
  const detailsExpanded = detailsOpen || detailsReasons.length > 0
  const detailsChips = resolveDetailsChips({
    documentType: watchDocumentType,
    isSelfBilled,
    invoiceDate: watchInvoiceDate || '',
    dueDate: watchDueDate || '',
    validUntil: watchValidUntil || '',
    currency: watchCurrency,
    language: documentLanguage,
    dimensionsEnabled: dimensionsEnabled && isInvoiceDoc,
    dims: hasDimensionValues(defaultDims) ? compactDimensions(defaultDims) : null,
  })
  const dueDays = termDays(watchInvoiceDate || '', watchDueDate || '')
  const validityDays = termDays(watchInvoiceDate || '', watchValidUntil || '')
  const detailsReasonLabel = (reason: DetailsReason) =>
    reason === 'currency' ? watchCurrency : tForm(`details_reason_${reason}`)
  const detailsAside =
    detailsReasons.length > 0 ? (
      tForm('details_aside_reasons', { reasons: detailsReasons.map(detailsReasonLabel).join(', ') })
    ) : (
      <button type="button" className={QUIET_LINK_CLASS} onClick={() => setDetailsOpen(false)}>
        {tForm('details_fold')}
      </button>
    )

  // Kund: one muted line, an exception chip for anything but a Swedish
  // business, and the VIES state of an EU business.
  const customerTypeLabel =
    selectedCustomer?.customer_type === 'individual'
      ? tForm('customer_private')
      : selectedCustomer?.customer_type === 'eu_business'
        ? tForm('customer_eu')
        : selectedCustomer?.customer_type === 'non_eu_business'
          ? tForm('customer_non_eu')
          : null
  const customerLine = selectedCustomer
    ? [
        selectedCustomer.customer_type === 'individual' ? '' : selectedCustomer.org_number ?? '',
        [selectedCustomer.address_line1, postalPlaceLine(selectedCustomer)].filter(Boolean).join(', '),
        selectedCustomer.email ?? '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const viesLine =
    selectedCustomer?.customer_type === 'eu_business' &&
    selectedCustomer.vat_number_validated &&
    selectedCustomer.vat_number
      ? selectedCustomer.vat_number_validated_at
        ? tForm('vies_valid_on', {
            number: selectedCustomer.vat_number,
            date: formatDate(selectedCustomer.vat_number_validated_at),
          })
        : tForm('vies_valid', { number: selectedCustomer.vat_number })
      : null
  const watchInvoiceMarking = watch('invoice_marking')
  const markingShown = markingOpen || !!watchInvoiceMarking
  const deliveryAddressShown = deliveryAddressOpen || normalizeDeliveryAddress(watch('delivery_address')) !== null
  const deliveryCountryOptions = useMemo(() => getCountryOptions(locale === 'en' ? 'en' : 'sv'), [locale])

  // Skattereduktion: the rows that claim one, and what the section says.
  const deductionRowIndexes = (watchItems ?? [])
    .map((item, index) => (item?.line_type !== 'text' && item?.deduction_type ? index : -1))
    .filter((index) => index >= 0)
  const hasAnyRotRutLine =
    isInvoiceDoc && (watchItems ?? []).some((i) => i?.deduction_type === 'rot' || i?.deduction_type === 'rut')
  const deductionKinds = new Set(deductionRowIndexes.map((index) => watchItems[index]?.deduction_type))
  // The one ROT or RUT amount an invoice can set itself. Kept on screen with
  // its reason when a typed one no longer goes with the rows.
  const fullDeduction = computeInvoiceDeductionTotal(deductionItems, { currency: watchCurrency })
  const offersOwnDeduction =
    ownDeduction !== null ||
    (isLedgerCurrency(watchCurrency) && deductionKinds.size === 1 && !deductionKinds.has('gron_teknik'))
  const deductionAside =
    deductionKinds.size === 1
      ? deductionKinds.has('rot')
        ? tForm('deduction_aside_rot')
        : deductionKinds.has('rut')
          ? tForm('deduction_aside_rut')
          : tForm('deduction_aside_gron')
      : deductionKinds.size > 1
        ? tForm('deduction_aside_mixed')
        : null
  // The kundkort's personnummer only reaches the browser masked; show the
  // mask as what an empty field falls back to.
  const customerMaskedPersonalNumber =
    selectedCustomer?.personal_number && isMaskedPersonalNumber(selectedCustomer.personal_number)
      && selectedCustomer.personal_number !== UNDECRYPTABLE_PERSONAL_NUMBER_MASK
      ? selectedCustomer.personal_number
      : null
  // The stored number an empty field keeps: the draft's, or the one of the
  // buyer who remains when a shared draft goes back to one.
  const keptPersonnummerMasked = buyerRows[0]?.id
    ? (storedBuyerNumbers.get(buyerRows[0].id) ?? null)
    : storedPersonnummerMasked
  // Öresavrundning applies to this total if it is on: the Summering row and
  // its switch show only then.
  const { rounding: potentialRounding } = getAmountToPay(
    { total, currency: watchCurrency, ore_rounding: true, deduction_total: deductionTotal },
    null,
  )

  // Betalning: the summary line from the same functions the PDF uses.
  const watchQrMode = watch('qr_mode')
  const chosenPayee = watchPayeeAccount
    ? payeeState?.accounts.find((account) => account.id === watchPayeeAccount) ?? null
    : null
  const chosenPayeeDetails = chosenPayee ? cashAccountPayee(chosenPayee) : null
  const printablePaymentLink = (() => {
    const url = watchPaymentLinkUrl?.trim()
    if (!url) return null
    try {
      return new URL(url).protocol === 'https:' ? url : null
    } catch {
      // not a URL: no link is printed, and the form refuses it on save
      return null
    }
  })()
  const paymentSummaryInput: EditorPaymentSummaryInput | null =
    companySettings && !isSelfBilled && watchDocumentType === 'invoice'
      ? {
          settings: companySettings,
          currency: watchCurrency as Currency,
          payee: chosenPayeeDetails,
          invoice: {
            invoice_number: printedNumber ?? null,
            document_type: watchDocumentType,
            total,
            deduction_total: deductionTotal,
            ore_rounding: oreRounding,
            qr_mode: watchQrMode ?? null,
            payment_link_url: printablePaymentLink,
            due_date: watchDueDate || null,
            invoice_date: watchInvoiceDate || null,
          },
          customer: selectedCustomer,
          lang: documentLanguage,
          autoPaymentLink: paymentLinkMode === 'auto',
        }
      : null
  const paymentSummary = paymentSummaryInput ? buildEditorPaymentSummary(paymentSummaryInput) : null
  // A foreign-currency invoice with nothing to pay to: the accounts that can
  // carry it once chosen, instead of the SEK details form (crm#1273).
  const foreignChoice = foreignPayeeChoice({
    summary: paymentSummary,
    currency: watchCurrency as Currency,
    accounts: payeeState?.accounts ?? null,
    canEditCompany: isCompanyAdmin && canWrite,
    label: payeeAccountLabel,
  })
  const paymentOverridden = Boolean(watchQrMode) || Boolean(watchPayeeAccount)
  const qrReasonFor = (mode: InvoiceQrMode): string | null => {
    if (!paymentSummaryInput) return null
    const summary = buildEditorPaymentSummary({
      ...paymentSummaryInput,
      invoice: { ...paymentSummaryInput.invoice, qr_mode: mode },
    })
    if (summary.qr.kind) return null
    const reason = paymentReason(summary, {
      lang: documentLanguage,
      showOcr: companySettings?.invoice_show_ocr ?? true,
    })
    return reason ? tPay(reason.key) : null
  }
  const paymentCompany = companySettings
    ? companyWithInvoicePaymentAccount(companySettings, watchCurrency as Currency, chosenPayeeDetails)
    : null
  const printedPayee = {
    bankgiro: paymentCompany?.bankgiro?.trim() || null,
    plusgiro: paymentCompany?.plusgiro?.trim() || null,
    // Grouped the way the PDF and the email print it ("123 118 11 89").
    swish: formatSwishForDisplay(paymentCompany?.swish?.trim() || null),
    bankAccount:
      paymentSummary?.methods.find((row) => row.key === 'bank_account')?.value ?? null,
  }
  const paymentPanelSettings = paymentSummaryInput ? companySettings : null
  // Betalas till: only when there is a real choice for the currency.
  const payeeField =
    !isSelfBilled &&
    watchDocumentType === 'invoice' &&
    payeeState &&
    (payeeOptions.length > 1 ||
      (payeeOptions.length === 1 && !defaultPayee) ||
      (watchPayeeAccount && payeeOptions.length > 0)) ? (
      <Controller
        name="payment_cash_account_id"
        control={control}
        render={({ field }) => (
          <Select
            value={field.value || PAYEE_DEFAULT}
            onValueChange={(value) => field.onChange(value === PAYEE_DEFAULT ? '' : value)}
          >
            <SelectTrigger aria-label={t('payee_account_label')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={PAYEE_DEFAULT}>
                {defaultPayee
                  ? t('payee_account_default', { account: payeeAccountLabel(defaultPayee) })
                  : t('payee_account_default_none')}
              </SelectItem>
              {payeeOptions.map((account) => (
                <SelectItem key={account.id} value={account.id}>
                  {payeeAccountLabel(account)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
    ) : null
  // Online payment link: manual paste or the Stripe auto toggle. Only real
  // invoices; hidden unless the company opted in, except when the draft
  // already carries a link.
  const paymentLinkField =
    !isSelfBilled && watchDocumentType === 'invoice' && (paymentLinksEnabled || hasExistingPaymentLink) ? (
      <div className="space-y-2 text-[13px]">
        <Label htmlFor="payment_link_url" className={FIELD_LABEL_CLASS}>
          {t('payment_link_label')}
        </Label>
        <Input
          id="payment_link_url"
          type="url"
          inputMode="url"
          placeholder={t('payment_link_placeholder')}
          className="text-[13px]"
          {...register('payment_link_url')}
        />
        {errors.payment_link_url ? (
          <p className="text-sm text-destructive">{errors.payment_link_url.message}</p>
        ) : (
          <p className={FIELD_HINT_CLASS}>
            {stripeConnected ? t('payment_link_hint_auto') : t('payment_link_hint')}
          </p>
        )}
        {stripeConnected && !watchPaymentLinkUrl?.trim() && (
          <div className="flex items-center gap-2">
            <Switch
              id="payment_link_auto"
              checked={watchPaymentLinkAuto ?? true}
              onCheckedChange={(v) => setValue('payment_link_auto', v, { shouldDirty: true })}
            />
            <Label htmlFor="payment_link_auto" className="text-[13px] font-normal text-muted-foreground">
              {t('payment_link_auto_label')}
            </Label>
          </div>
        )}
      </div>
    ) : null

  const statusLine = resolveEditorStatusLine({
    nextStep,
    missing: pdf.missing,
    documentType: watchDocumentType,
    pageCount: isSelfBilled ? null : pdf.pageCount,
    previewFailed: Boolean(pdf.error),
    notes: formValues.notes ?? '',
    productRowCount,
    hasDeduction: hasAnyDeduction,
    dateLock,
    sellerVatMissing,
    registryVatRegistered:
      !isSelfBilled &&
      watchDocumentType !== 'delivery_note' &&
      registrationMissingFromSetting(vatRegistered, registryVat),
    partiesMissing:
      partiesVerdict === 'seller_missing' || partiesVerdict === 'buyer_missing'
        ? { verdict: partiesVerdict, customerId: selectedCustomer?.id ?? null }
        : null,
  })
  const [pane, setPane] = useState<EditorPane>('form')
  const describeStep = (step: NextStep) => ({
    prefix: t('next_step_prefix'),
    label:
      step.kind === 'ready'
        ? ''
        : step.kind === 'row_incomplete'
          ? t('next_step_row_incomplete', { index: step.index + 1 })
          : nextStepLabels[step.kind],
  })
  // A jump link in the preview pane at narrow widths: show the form first,
  // then focus the field once it is laid out.
  const jumpToStep = (step: NextStep) => {
    setPane('form')
    window.setTimeout(() => focusStep(step), 0)
  }
  const renderStatusLine = (className?: string) => (
    <EditorStatusLine
      status={statusLine}
      describeStep={describeStep}
      onStep={jumpToStep}
      canAddPayee={isCompanyAdmin && canWrite}
      onAddPayee={openPayeeFix}
      onFixDate={() => focusSettingsField('invoice_date')}
      canEditTaxSettings={isCompanyAdmin && canWrite}
      className={className}
    />
  )

  // Cmd/Ctrl+Enter runs the primary (it opens the confirm; Enter there
  // sends). Through refs so the listener is bound once.
  const requestIntentRef = useRef(requestIntent)
  const primaryIntentRef = useRef(primaryAction.intent)
  useEffect(() => {
    requestIntentRef.current = requestIntent
    primaryIntentRef.current = primaryAction.intent
  })
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return
      // A dialog (confirm, new customer, bank details) owns the keyboard.
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      requestIntentRef.current(primaryIntentRef.current)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // ?intent=issue_paid: Skapa kontantfaktura on Ordrar (crm#2322) lands on
  // the draft with the kontantfaktura confirm open, once what the confirm
  // reads has loaded (the company, the customer, the accounts). The flag
  // leaves the URL first, so a reload does not open it again. Opening it is
  // the whole step: nothing is issued until the user confirms.
  const searchParams = useSearchParams()
  const arrivesToIssuePaid = isEditMode && searchParams.get('intent') === 'issue_paid'
  const arrivalIntentDone = useRef(false)
  const readyToIssuePaid =
    companySettings !== null && selectedCustomer !== null && !accountsLoading && paidAtIssueAccounts !== null
  useEffect(() => {
    if (!arrivesToIssuePaid || arrivalIntentDone.current || !readyToIssuePaid) return
    arrivalIntentDone.current = true
    router.replace(pathname, { scroll: false })
    requestIntentRef.current({ kind: 'issue_paid' })
  }, [arrivesToIssuePaid, readyToIssuePaid, router, pathname])

  // ===== Confirm dialog ====================================================
  const closeConfirm = () => {
    setConfirmIntent(null)
    setSwedishVatAcknowledged(false)
  }
  // One document: the confirm draws the form as it is, and sends what it draws.
  const confirmData = formValues
  const confirmDocType = confirmData.document_type
  // Kontantfaktura (crm#1281): issued paid at once to an account active in
  // the chart that the rule allows (19xx, 1686 or a store payment-method
  // account, crm#2324). The default is the account the webshop order this
  // draft came from books its payment method to (crm#2323), else the
  // account the invoice asks to be paid to, else the primary bank account.
  // The receipt is mailed when email can go.
  const isPaidConfirm = confirmIntent?.kind === 'issue_paid'
  const paidProviderAccounts = paidAtIssueAccounts?.provider_accounts ?? []
  const paidAccountOptions = activeAccounts.filter((account) =>
    isPaidAtIssueAccount(account.account_number, paidProviderAccounts),
  )
  const payeeLedgerAccount = (
    watchPayeeAccount ? payeeState?.accounts.find((account) => account.id === watchPayeeAccount) : defaultPayee
  )?.ledger_account
  const defaultPaidAccount =
    [paidAtIssueAccounts?.order_account, payeeLedgerAccount, paymentLedger].find(
      (candidate) => candidate && paidAccountOptions.some((option) => option.account_number === candidate),
    ) ??
    paidAccountOptions[0]?.account_number ??
    ''
  const paidAccount = paidAccountChoice || defaultPaidAccount
  const paidEmailAvailable = channelOptions.some((option) => option.channel === 'email' && option.available)
  const paidChannel: EditorChannel = paidEmailAvailable && paidEmailReceipt ? 'email' : 'manual'
  const confirmChannel = confirmIntent?.kind === 'send' ? confirmIntent.channel : isPaidConfirm ? paidChannel : null
  // Only a faktura continues the company's series through the settings; a
  // numbered draft keeps its number.
  const confirmContinuation =
    confirmDocType === 'invoice' && !(isEditMode && initial?.invoice_number) ? seriesContinuation : null
  const confirmNumber =
    confirmDocType === 'delivery_note' && !isEditMode
      ? null
      : (isEditMode ? initial?.invoice_number : null) ?? confirmContinuation?.number ?? numberPreview
  const confirmDoc = tShell(`doc_${confirmDocType}`)
  const confirmCustomer = selectedCustomer?.name ?? ''
  // A mailbox send names its provider in the title and the Utskick row.
  const confirmMailbox = confirmChannel && isMailboxChannel(confirmChannel) ? confirmChannel : null
  const confirmProvider = confirmMailbox ? DIGITAL_MAILBOX_PROVIDER_NAMES[confirmMailbox] : ''
  const confirmTitleKey =
    confirmIntent?.kind === 'create'
      ? 'confirm_title_create'
      : isPaidConfirm
        ? 'confirm_title_paid'
        : confirmChannel === 'email'
        ? 'confirm_title_email'
        : confirmChannel === 'peppol'
          ? 'confirm_title_peppol'
          : confirmMailbox
            ? 'confirm_title_mailbox'
            : 'confirm_title_manual'
  const confirmTitle = confirmNumber
    ? tShell(confirmTitleKey, { doc: confirmDoc, number: confirmNumber, customer: confirmCustomer, provider: confirmProvider })
    : tShell(`${confirmTitleKey}_no_number`, { doc: confirmDoc, customer: confirmCustomer, provider: confirmProvider })
  const confirmCurrency = confirmData.currency as Currency
  const confirmRows: Array<{ label: string; value: string }> = []
  // An e-faktura carries the product rows only: say so before the send, as
  // the invoice page's Peppol confirm does.
  const confirmPeppolTextRowsLeftOut =
    confirmChannel === 'peppol' ? countTextRowsLeftOutOfPeppol(confirmData.items) : 0
  if (confirmChannel === 'email') {
    confirmRows.push({
      label: tShell('confirm_row_to'),
      value: [tShell('confirm_to_with_pdf', { email: selectedCustomer?.email ?? '' }), ...(isCompanyAdmin ? extraCc : [])].join(', '),
    })
  } else if (confirmChannel === 'peppol') {
    confirmRows.push({
      label: tShell('confirm_row_channel'),
      value: tShell('confirm_channel_peppol', {
        // Where the send addresses it: the card's own Peppol id, else 0007 and the org number.
        recipient: buyerPeppolRecipientLabel(selectedCustomer),
      }),
    })
  } else if (confirmMailbox) {
    confirmRows.push({
      label: tShell('confirm_row_channel'),
      value: tShell('confirm_channel_mailbox', { provider: confirmProvider }),
    })
  } else if (confirmChannel) {
    confirmRows.push({
      label: tShell('confirm_row_channel'),
      value: tShell(isPaidConfirm ? 'confirm_paid_channel_manual' : 'confirm_channel_manual'),
    })
  }
  confirmRows.push({
    label: tShell('confirm_row_number'),
    value: confirmContinuation
      ? tShell('confirm_number_continues', { number: confirmContinuation.number, highest: confirmContinuation.highest })
      : confirmNumber
        ? tShell('confirm_number_locks', { number: confirmNumber })
        : tShell('confirm_number_next'),
  })
  if (registrationVat) {
    confirmRows.push({
      label: tForm('vat_registration_label'),
      value: `${getCountryName(registrationVat.registration.country, locale === 'en' ? 'en' : 'sv')}, ${registrationVat.registration.vat_number}`,
    })
  }
  if (confirmDocType === 'quote') {
    confirmRows.push({
      label: tShell('confirm_row_total'),
      value: tShell('confirm_amount_valid', {
        amount: formatCurrency(displayedToPay, confirmCurrency),
        date: withQuoteValidity({ document_type: 'quote', due_date: confirmData.due_date, valid_until: confirmData.valid_until }).due_date,
      }),
    })
  } else if (isPaidConfirm) {
    confirmRows.push({
      label: tShell('confirm_row_paid'),
      value: tShell('confirm_paid_value', {
        amount: formatCurrency(displayedToPay, confirmCurrency),
        date: confirmData.invoice_date,
      }),
    })
  } else if (confirmDocType !== 'delivery_note') {
    confirmRows.push({
      label: hasAnyDeduction || confirmDocType === 'invoice' ? t('to_pay_label') : t('total_label'),
      value: tShell('confirm_amount_due', {
        amount: formatCurrency(displayedToPay, confirmCurrency),
        date: confirmData.due_date,
      }),
    })
  }
  const entityType: EntityType =
    (companySettings?.entity_type as EntityType | null | undefined) ?? company?.entity_type ?? 'enskild_firma'
  // The voucher is stated in kronor only for a SEK invoice (the rate is the send's).
  const confirmInForeignCurrency = confirmCurrency !== 'SEK'
  const oreAccountOff = oreRoundingAccountOff(
    allAccounts.find((account) => account.account_number === ORE_ROUNDING_ACCOUNT),
  )
  // The form as the confirm's voucher previews read it. With 3740 switched
  // off, both the issue and the payment at issue book the exact total.
  const confirmDraft: DraftVoucherInput | null = confirmIntent
    ? {
        invoiceNumber: confirmNumber ?? null,
        invoiceDate: confirmData.invoice_date,
        currency: confirmCurrency,
        vatTreatment: vatRules?.treatment ?? 'standard_25',
        deliveryCountry:
          registrationVat?.choice.delivery_country ??
          (carriedVatRules?.ok && carriedVat.kind === 'stated' ? carriedVat.pair.delivery_country : null),
        vatRegistered,
        defaultVatRate: vatRules?.rate || 25,
        items: registrationVat
          ? registrationBookedRows(registrationVat.sale, confirmData.items, registrationVat.plan.defaultRate)
          : confirmData.items,
        defaultDimensions: defaultDims,
        entityType,
        oreRounding: oreAccountOff ? undefined : oreRounding,
        ownDeduction: typedOwnDeduction(confirmData.deduction_amount),
      }
    : null
  let confirmVoucher: ConfirmVoucher | null = null
  if (confirmIntent?.kind === 'create') {
    confirmVoucher = { kind: 'note', text: tShell('confirm_create_note') }
  } else if (isPaidConfirm && confirmDraft) {
    // One verifikat in either accounting method: the payment account against
    // revenue and VAT, the generator the payment at issue books with.
    const lines = paidAccount
      ? proposeDraftCashLines(confirmDraft, paidAccount, { deferDeductionShare: accountingMethod === 'cash' })
      : []
    confirmVoucher =
      lines.length > 0
        ? {
            kind: 'lines',
            date: confirmData.invoice_date,
            lines: voucherLineViews(lines),
          }
        : {
            kind: 'note',
            text: tShell(
              !paidAccount
                ? 'confirm_paid_no_account'
                : confirmInForeignCurrency
                  ? 'confirm_voucher_paid_foreign'
                  : 'confirm_voucher_paid',
            ),
          }
  } else if (confirmChannel && confirmDocType === 'invoice' && confirmDraft) {
    if (!booksOnIssue) {
      confirmVoucher = {
        kind: 'note',
        text: accountingMethod === 'cash' ? tShell('confirm_voucher_cash') : tShell('confirm_voucher_deferred'),
      }
    } else if (confirmInForeignCurrency) {
      confirmVoucher = { kind: 'note', text: tShell('confirm_voucher_foreign') }
    } else {
      const lines = proposeDraftSendLines(confirmDraft)
      if (lines.length > 0) {
        // The periodisering entries the send books besides this verifikat.
        const accrualDates = draftAccrualEntryDates(confirmDraft)
        confirmVoucher = {
          kind: 'lines',
          date: confirmData.invoice_date,
          lines: voucherLineViews(lines),
          note:
            accrualDates.length > 0
              ? tShell('confirm_voucher_accruals', { count: accrualDates.length, first: accrualDates[0] })
              : undefined,
        }
      }
    }
  }
  const confirmLabel =
    confirmIntent?.kind === 'create'
      ? tShell('action_create_without_sending')
      : isPaidConfirm
        ? tShell('action_issue_paid_confirm')
        : tShell(resolveSendLabel({ documentType: confirmDocType, channel: confirmChannel ?? channel, booksOnIssue }))
  // Bilagor in the confirm (#79, crm#1315): the same rule and section as the
  // invoice page's send dialog. A saved draft attaches each file at once; a
  // new document holds them until the send saves it (send-sequence step 2).
  const confirmAttachments: InvoiceAttachmentsTarget | null =
    canWrite &&
    offersInvoiceAttachments({
      channel: confirmIntent?.kind === 'send' ? confirmIntent.channel : null,
      status: isEditMode ? (initial?.status ?? null) : null,
      isSandbox,
      canEmail: hasEmailSend,
      invoicer: isInvoicer,
    })
      ? isEditMode && initial?.id
        ? { kind: 'invoice', invoiceId: initial.id }
        : { kind: 'staged', files: stagedAttachments, onChange: setStagedAttachments }
      : null
  // A send or a kontantfaktura issues the invoice: a refused name or address
  // (one that turned so while the dialog was open, as when the buyer's VAT
  // number validates into a reverse charge) blocks the confirm, so nothing
  // is saved and numbered for the send to refuse.
  const partiesRefuseConfirm =
    confirmIntent?.kind !== 'create' &&
    (partiesUnknown || partiesVerdict === 'seller_missing' || partiesVerdict === 'buyer_missing')
  const confirmDisabled =
    !canWrite ||
    (isPaidConfirm && !isPaidAtIssueAccount(paidAccount, paidProviderAccounts)) ||
    (needsSwedishVatAcknowledgement && !swedishVatAcknowledged) ||
    partiesRefuseConfirm ||
    (confirmChannel === 'email' && isCompanyAdmin && extraCcError !== null)

  // ===== Top bar ===========================================================
  // Locked: quotes and delivery notes are numbered from their own series at
  // insert, so a saved one cannot change type (the API refuses it too).
  const docTypeLocked = isEditMode && (initial?.document_type === 'quote' || initial?.document_type === 'delivery_note')
  const documentTypeOptions: Array<{ value: InvoiceDocumentType; label: string }> | null =
    isSelfBilled || docTypeLocked
      ? null
      : [
          { value: 'invoice', label: t('doctype_invoice') },
          // Kinds switched off in Inställningar > Försäljning are hidden
          // unless this document already is one.
          ...(watchDocumentType === 'proforma' || isInvoiceTypeEnabled(companySettings, 'proforma_enabled')
            ? [{ value: 'proforma' as const, label: t('doctype_proforma') }]
            : []),
          ...(watchDocumentType === 'quote' || isInvoiceTypeEnabled(companySettings, 'quotes_enabled')
            ? [{ value: 'quote' as const, label: t('doctype_quote') }]
            : []),
          { value: 'delivery_note', label: t('doctype_delivery_note') },
        ]
  const updatedAt = initial?.updated_at ? new Date(initial.updated_at) : null
  // "Utkast · får nummer 004 när den skickas": the number the document will
  // get sits with its state in the top bar (lib/invoices/editor/top-bar-meta).
  const metaText = resolveTopBarMeta({
    selfBilled: isSelfBilled,
    copyOf: isCopyMode && copyInitial ? copyInitial.source_invoice_number : null,
    savedAt:
      isEditMode && updatedAt && !Number.isNaN(updatedAt.getTime())
        ? todayIsoStockholm(updatedAt) === todayIsoStockholm()
          ? format(updatedAt, 'HH:mm')
          : format(updatedAt, 'yyyy-MM-dd HH:mm')
        : null,
    documentType: watchDocumentType,
    preliminaryNumber,
  })
    .map((part) => ('values' in part ? tShell(part.key, part.values) : tShell(part.key)))
    .join(' · ')
  const menuEntries: { channels: TopBarMenuEntry[]; actions: TopBarMenuEntry[] } | null = editorMenu
    ? {
        channels: editorMenu.channels.map((entry) => ({
          key: entry.channel,
          label: tShell(entry.label),
          mark: channelMark(entry.channel),
          selected: entry.selected,
          disabled: !entry.available || !canWrite,
          // A mailbox says where the faktura lands ("Till kundens Kivra").
          reason: entry.reason
            ? tShell(CHANNEL_BLOCK_KEYS[entry.reason])
            : isMailboxChannel(entry.channel)
              ? tShell('channel_mailbox_hint', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[entry.channel] })
              : null,
          onSelect: () => requestIntent(entry.intent),
        })),
        actions: editorMenu.actions.map((entry) => ({
          key: entry.intent.kind,
          label: tShell(entry.label),
          disabled: !canWrite,
          // Says when to pick it: the Fortnox "kontantfaktura" (crm#1281).
          reason: entry.intent.kind === 'issue_paid' ? tShell('action_issue_paid_hint') : null,
          onSelect: () => requestIntent(entry.intent),
        })),
      }
    : null
  const breadcrumb =
    watchDocumentType === 'quote' && !isSelfBilled
      ? { label: tNav('quotes'), href: '/quotes' }
      : { label: tNav('invoices'), href: '/invoices' }

  return (
    <>
    <InvoiceEditorShell
      pane={pane}
      onPaneChange={setPane}
      renderTopBar={(paneSwitch) => (
        <EditorTopBar
          breadcrumb={breadcrumb}
          title={titleText}
          documentTypes={documentTypeOptions}
          documentType={watchDocumentType}
          onDocumentTypeChange={(value) =>
            setValue('document_type', value, { shouldDirty: true, shouldValidate: false })
          }
          help={
            <>
              <p>{isSelfBilled ? tShell('help_self_billed') : tShell('help')}</p>
              {isCopyMode && copyInitial && (
                <p className="mt-2">{t('copy_notice', { number: copyInitial.source_invoice_number })}</p>
              )}
            </>
          }
          meta={metaText}
          paneSwitch={paneSwitch}
          primary={{
            label: tShell(primaryAction.label),
            onClick: () => requestIntent(primaryAction.intent),
            disabled: inFlight || !canWrite,
            loading: inFlight && confirmIntent === null,
            title: !canWrite ? t('viewer_disabled_tooltip') : undefined,
            locked: !canWrite,
          }}
          menu={menuEntries}
          failure={headerFailure.failure}
        />
      )}
      preview={
        isSelfBilled ? null : (
          <EditorPreviewPane
            documentLabel={docTypeLabel}
            pdf={pdf}
            statusLine={renderStatusLine()}
            emailDisabledReason={emailDisabledReason}
            renderEmail={() => (
              <EditorEmailPreview
                requestBody={emailRequestBody}
                override={emailOverride}
                onOverrideChange={setEmailOverride}
                canAddCopies={isCompanyAdmin}
                extraCcText={extraCcText}
                onExtraCcTextChange={setExtraCcText}
                extraCcError={extraCcError}
              />
            )}
          />
        )
      }
      form={
      // No submit button inside: every action runs from the top bar
      // (requestIntent), and Enter in a field never sends.
      <form noValidate onSubmit={(event) => event.preventDefault()}>
        {paymentPanelOpen && paymentPanelSettings && (
          // "Betalning och utseende" takes the column's place; the form
          // stays mounted (hidden) so nothing typed is lost.
          <PaymentPanel
            scope={paymentPanelScope}
            onScopeChange={setPaymentPanelScope}
            canEditCompany={isCompanyAdmin && canWrite}
            settings={paymentPanelSettings}
            printed={printedPayee}
            onSettingsSaved={handleSettingsSaved}
            invoiceQrMode={watchQrMode ?? null}
            onInvoiceQrModeChange={(mode) => setValue('qr_mode', mode, { shouldDirty: true })}
            qrReasonFor={qrReasonFor}
            payeeField={payeeField}
            paymentLinkField={paymentLinkField}
            onClose={() => {
              setPaymentPanelOpen(false)
              // Back where "Ändra" was.
              window.setTimeout(() => {
                document.getElementById('invoice-editor-payment')?.scrollIntoView({ block: 'center' })
              }, 0)
            }}
          />
        )}
        <div hidden={paymentPanelOpen && paymentPanelSettings !== null} className="space-y-8">
          {/* ===== Kund ===== */}
          <EditorSection
            label={
              <>
                {isSelfBilled ? ts('customer_label') : t('customer_card_title')}
              </>
            }
            aside={
              !selectedCustomer && canWrite ? (
                <button
                  type="button"
                  className={QUIET_LINK_CLASS}
                  onClick={() => {
                    setCreateCustomerPrefill('')
                    setIsCreateCustomerOpen(true)
                  }}
                >
                  + {tForm('new_customer')}
                </button>
              ) : selectedCustomer && canWrite ? (
                <button type="button" className={QUIET_LINK_CLASS} onClick={() => setIsEditCustomerOpen(true)}>
                  {tForm('edit_customer')}
                </button>
              ) : null
            }
          >
            {isSelfBilled && (
              <p className="-mt-1 mb-3 text-xs text-muted-foreground">{ts('issuer_card_description')}</p>
            )}
            <Controller
              name="customer_id"
              control={control}
              render={({ field }) => (
                <CustomerCombobox
                  value={field.value}
                  customers={customers}
                  keepId={keepCustomerId}
                  onChange={field.onChange}
                  inputRef={customerTriggerRef}
                  className="h-11 text-[15px]"
                  aria-required
                  loading={customersLoading}
                  loadingLabel={t('loading_customers')}
                  emptyLabel={t('no_customers_yet')}
                  onCreateCustomer={(prefill) => {
                    setCreateCustomerPrefill(prefill)
                    setIsCreateCustomerOpen(true)
                  }}
                />
              )}
            />
            {/* The customer list could not be read: said under the picker it
                feeds, muted (the page's one ochre line is the status line). */}
            {customersError ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground" role="alert">
                <span>{t('load_customers_failed_title')}</span>
                <Button variant="link" onClick={() => void refreshCustomers()}>
                  {tCommon('retry')}
                </Button>
              </div>
            ) : null}
            {selectedCustomer && (
              <div
                className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground"
                data-ph-mask=""
              >
                {customerTypeLabel && <Badge variant="secondary">{customerTypeLabel}</Badge>}
                <span>{customerLine}</span>
              </div>
            )}
            {/* Why the VAT treatment is what it is, muted: the page's single
                ochre line is the status line. The VIES check for an
                unvalidated EU customer sits inline; a validated one says so. */}
            {selectedCustomer && vatWarnings.length > 0 ? (
              <VatTreatmentNotice
                className="mt-2"
                tone="muted"
                customer={selectedCustomer}
                lineVatRates={effectiveLineVatRates}
                onValidated={handleCustomerVatValidated}
              />
            ) : viesLine ? (
              <p className="mt-2 text-xs leading-5 text-muted-foreground" data-ph-mask="">
                {viesLine}
              </p>
            ) : null}
            {errors.customer_id && (
              <p className="mt-2 text-sm text-destructive">{errors.customer_id.message}</p>
            )}

            {/* The VAT number the invoice is made under, for a company with
                one in another country too. First of the VAT statements: under
                another country's number none of the Swedish ones applies. */}
            {registrationsOffered.length > 0 && (
              <InvoiceVatRegistrationField
                registrations={registrationsOffered}
                swedishVatNumber={companySettings?.vat_number ?? null}
                current={registrationVat}
                destinationId={GOODS_DESTINATION_ID}
                attention={registrationAttention}
                note={registrationNote ? pickVatWarningMessage(registrationNote, locale) : null}
                onRegistration={handleRegistrationPick}
                onPurpose={(purpose) => {
                  if (registrationVat) changeRegistration({ ...registrationVat.choice, purpose, delivery_country: null })
                }}
                onDestination={(delivery_country) => {
                  if (registrationVat) setRegistrationChoice({ ...registrationVat.choice, delivery_country })
                }}
                labelClassName={FIELD_LABEL_CLASS}
              />
            )}
            {/* Unread is not "none": without this a company that sells from
                another country would find only its Swedish number here. */}
            {registrationsApply && Boolean(registrationsError) && vatRegistrations.length === 0 && (
              <AttnLine
                className="mt-4 text-muted-foreground"
                action={{ label: tCommon('retry'), onClick: () => void refreshRegistrations() }}
              >
                {tRegistrations('load_failed')}
              </AttnLine>
            )}

            {/* Omvänd betalningsskyldighet for construction services
                (crm#1007): the seller states it per invoice, so it sits with
                the buyer it depends on, only for a Swedish business. Most
                invoices to a Swedish business are not construction services,
                so it waits behind an add-link like Märkning; it shows open
                when asked for, ticked, or stored on the invoice. The buyer's
                Swedish VAT number must print on the invoice: when the card
                lacks it, one click saves the one the org number gives. */}
            {domesticReverseChargeAvailable && !reverseChargeOpen && !domesticReverseCharge && (
              <button
                type="button"
                className={cn(ADD_ROW_LINK_CLASS, 'mt-3')}
                onClick={() => {
                  setReverseChargeOpen(true)
                  window.setTimeout(() => document.getElementById('domestic-reverse-charge')?.focus(), 0)
                }}
              >
                + {tForm('domestic_reverse_charge_add')}
              </button>
            )}
            {domesticReverseChargeAvailable && (reverseChargeOpen || domesticReverseCharge) && (
              <div className="mt-3 space-y-1">
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="domestic-reverse-charge"
                    checked={domesticReverseCharge}
                    onCheckedChange={(checked) => {
                      setReverseChargeOpen(true)
                      handleDomesticReverseChargeChange(checked === true)
                    }}
                    className="mt-0.5"
                  />
                  <Label htmlFor="domestic-reverse-charge" className="text-[13px] font-normal leading-5">
                    {tForm('domestic_reverse_charge_label')}
                  </Label>
                  <HelpPopover className="mt-0.5 shrink-0">
                    {tForm('domestic_reverse_charge_hint')}
                  </HelpPopover>
                </div>
                {buyerVatNumberMissing && selectedCustomer && (
                  <AttnLine
                    className="pl-6 text-muted-foreground"
                    action={
                      derivedBuyerVatNumber && canWrite
                        ? {
                            label: isSavingBuyerVatNumber
                              ? tForm('domestic_reverse_charge_vat_saving')
                              : tForm('domestic_reverse_charge_use_vat', { number: derivedBuyerVatNumber }),
                            onClick: () => void handleUseBuyerVatNumber(derivedBuyerVatNumber),
                          }
                        : { label: tVat('open_customer_action'), href: `/customers/${selectedCustomer.id}` }
                    }
                  >
                    {tForm('domestic_reverse_charge_vat_missing')}
                  </AttnLine>
                )}
              </div>
            )}

            {/* A copy of, or a draft for, goods sold abroad: where they go
                decides the VAT, so it is shown, and asked again for another
                customer (lib/invoices/copy-invoice.ts). */}
            {goodsDestinationShown && (
              <div className="mt-4 space-y-2">
                <GoodsDestinationField
                  id={GOODS_DESTINATION_ID}
                  carried={carriedVat}
                  onAnswer={handleGoodsDestinationChange}
                  // The rows follow the answer by the customer's card, so it waits for the list.
                  disabled={!selectedCustomer || customersLoading}
                  labelClassName={FIELD_LABEL_CLASS}
                />
                {carriedVatRules?.ok === false && selectedCustomer && (
                  <AttnLine
                    className="text-muted-foreground"
                    action={{ label: tVat('open_customer_action'), href: `/customers/${selectedCustomer.id}` }}
                  >
                    {getErrorMessage({ error: { code: carriedVatRules.code } }, { locale, context: 'invoice' })}
                  </AttnLine>
                )}
              </div>
            )}

            {/* References are per-invoice data, not defaults: always visible
                next to the customer (crm#136, crm#187). Märkning is asked for
                when needed. Self-billed mode keeps not rendering them. */}
            {!isSelfBilled && (
              <>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <div className="min-w-0 space-y-2">
                    <Label className={FIELD_LABEL_CLASS}>{t('your_reference_label')}</Label>
                    <Controller
                      name="your_reference"
                      control={control}
                      render={({ field }) => (
                        <TagInput
                          value={field.value ?? ''}
                          onChange={field.onChange}
                          placeholder={t('your_reference_placeholder')}
                          className="text-[13px]"
                        />
                      )}
                    />
                  </div>
                  <div className="min-w-0 space-y-2">
                    <Label className={FIELD_LABEL_CLASS}>{t('our_reference_label')}</Label>
                    <Controller
                      name="our_reference"
                      control={control}
                      render={({ field }) => (
                        <TagInput
                          value={field.value ?? ''}
                          onChange={field.onChange}
                          placeholder={t('our_reference_placeholder')}
                          className="text-[13px]"
                        />
                      )}
                    />
                  </div>
                </div>
                {/* Fakturamärkning: one buyer-required marking string
                    (kostnadsställe/projekt/PO), separate from Er referens.
                    Plain input, never comma-split. */}
                {markingShown && (
                  <div className="mt-4 space-y-2">
                    <Label htmlFor="invoice_marking" className={FIELD_LABEL_CLASS}>
                      {t('invoice_marking_label')}
                    </Label>
                    <Input
                      id="invoice_marking"
                      maxLength={200}
                      placeholder={t('invoice_marking_placeholder')}
                      className="text-[13px]"
                      {...register('invoice_marking')}
                    />
                  </div>
                )}
                {/* Leveransadress (crm#1547): where the goods go when that is
                    not the customer's address. Printed under the buyer on the
                    PDF and carried to Peppol; most invoices have none, so it
                    waits behind an add-link like Märkning. */}
                {deliveryAddressShown && (
                  <div role="group" aria-labelledby="delivery-address-title" className="mt-4" data-ph-mask="">
                    <p id="delivery-address-title" className="mb-2 text-xs text-muted-foreground">
                      {tForm('delivery_address_label')}
                    </p>
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <Label htmlFor="delivery_address_name" className={FIELD_LABEL_CLASS}>
                          {tForm('delivery_address_name')}
                        </Label>
                        <Input
                          id="delivery_address_name"
                          maxLength={DELIVERY_ADDRESS_MAX_LENGTH.name}
                          className="text-[13px]"
                          {...register('delivery_address.name')}
                        />
                      </div>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <div className="min-w-0 space-y-2">
                          <Label htmlFor="delivery_address_line1" className={FIELD_LABEL_CLASS}>
                            {tForm('delivery_address_line1')}
                          </Label>
                          <Input
                            id="delivery_address_line1"
                            maxLength={DELIVERY_ADDRESS_MAX_LENGTH.address_line1}
                            className="text-[13px]"
                            {...register('delivery_address.address_line1')}
                          />
                        </div>
                        <div className="min-w-0 space-y-2">
                          <Label htmlFor="delivery_address_line2" className={FIELD_LABEL_CLASS}>
                            {tForm('delivery_address_line2')}
                          </Label>
                          <Input
                            id="delivery_address_line2"
                            maxLength={DELIVERY_ADDRESS_MAX_LENGTH.address_line2}
                            className="text-[13px]"
                            {...register('delivery_address.address_line2')}
                          />
                        </div>
                      </div>
                      <div className="grid gap-4 sm:grid-cols-3">
                        <div className="min-w-0 space-y-2">
                          <Label htmlFor="delivery_address_postal_code" className={FIELD_LABEL_CLASS}>
                            {tForm('delivery_address_postal_code')}
                          </Label>
                          <Input
                            id="delivery_address_postal_code"
                            maxLength={DELIVERY_ADDRESS_MAX_LENGTH.postal_code}
                            className="text-[13px] tabular-nums"
                            {...register('delivery_address.postal_code')}
                          />
                        </div>
                        <div className="min-w-0 space-y-2">
                          <Label htmlFor="delivery_address_city" className={FIELD_LABEL_CLASS}>
                            {tForm('delivery_address_city')}
                          </Label>
                          <Input
                            id="delivery_address_city"
                            maxLength={DELIVERY_ADDRESS_MAX_LENGTH.city}
                            className="text-[13px]"
                            {...register('delivery_address.city')}
                          />
                        </div>
                        <div className="min-w-0 space-y-2">
                          <Label htmlFor="delivery_address_country" className={FIELD_LABEL_CLASS}>
                            {tForm('delivery_address_country')}
                          </Label>
                          <Controller
                            name="delivery_address.country"
                            control={control}
                            render={({ field }) => (
                              <Select
                                value={field.value || DELIVERY_COUNTRY_CUSTOMER}
                                onValueChange={(value) => field.onChange(value === DELIVERY_COUNTRY_CUSTOMER ? '' : value)}
                              >
                                <SelectTrigger id="delivery_address_country" className="text-[13px]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value={DELIVERY_COUNTRY_CUSTOMER}>
                                    {tForm('delivery_address_country_customer')}
                                  </SelectItem>
                                  {/* A code the API stored that the picker does not list. */}
                                  {field.value && !deliveryCountryOptions.some((option) => option.code === field.value) && (
                                    <SelectItem value={field.value}>{field.value}</SelectItem>
                                  )}
                                  {deliveryCountryOptions.map((option) => (
                                    <SelectItem key={option.code} value={option.code}>
                                      {locale === 'en' ? option.nameEn : option.name}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            )}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                )}
                {(!markingShown || !deliveryAddressShown) && (
                  <div className="mt-3 flex flex-wrap gap-4">
                    {!markingShown && (
                      <button
                        type="button"
                        className={ADD_ROW_LINK_CLASS}
                        onClick={() => {
                          setMarkingOpen(true)
                          window.setTimeout(() => setFocus('invoice_marking'), 0)
                        }}
                      >
                        + {t('invoice_marking_label')}
                      </button>
                    )}
                    {!deliveryAddressShown && (
                      <button
                        type="button"
                        className={ADD_ROW_LINK_CLASS}
                        onClick={() => {
                          setDeliveryAddressOpen(true)
                          window.setTimeout(() => setFocus('delivery_address.name'), 0)
                        }}
                      >
                        + {tForm('delivery_address_label')}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}

            {/* From the Inkorg (PH 325): what was read is a proposal to
                check against the document, one click away in a new tab. A
                customer the document did not say is told apart, with the
                name the document has when it is another. */}
            {isSelfBilled && fromInbox && (
              <p className="mt-4 text-sm text-muted-foreground">
                {ts(
                  !watchCustomerId
                    ? 'from_inbox_note_pick_customer'
                    : inboxCustomer?.from === 'history' && inboxCustomer.card.id === watchCustomerId
                      ? inboxCustomer.otherName ? 'from_inbox_note_only_customer_other_name' : 'from_inbox_note_only_customer'
                      : 'from_inbox_note',
                  { name: inboxCustomer?.otherName ?? '' },
                )}{' '}
                <a
                  className={QUIET_LINK_CLASS}
                  href={`/api/documents/${encodeURIComponent(fromInbox.documentId)}/inline`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {ts('from_inbox_open_document')}
                </a>
              </p>
            )}
            {isSelfBilled && (
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>{ts('external_number_label')}</Label>
                  <Input placeholder={ts('external_number_placeholder')} {...register('external_invoice_number')} />
                  {errors.external_invoice_number && (
                    <p className="text-sm text-destructive">{errors.external_invoice_number.message}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{ts('agreement_ref_label')}</Label>
                  <Input placeholder={ts('agreement_ref_placeholder')} {...register('self_billing_agreement_ref')} />
                </div>
                {/* The counterparty's issue date, the due date and our received
                    date are mandatory transcription fields, not defaults: keep
                    them visible instead of folded into Detaljer, where the
                    silent today-default registered wrong dates on immutable
                    self-billed invoices (issue #1820). */}
                <div className="grid gap-4 sm:col-span-2 sm:grid-cols-3">
                  <div className="space-y-2">
                    <Label>{ts('invoice_date_label')}</Label>
                    <Input
                      type="date"
                      {...register('invoice_date')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    {errors.invoice_date && (
                      <p className="text-sm text-destructive">{errors.invoice_date.message}</p>
                    )}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="due_date">{t('due_date_label')}</Label>
                    <Input
                      id="due_date"
                      type="date"
                      {...register('due_date')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    {errors.due_date ? (
                      <p className="text-sm text-destructive">{errors.due_date.message}</p>
                    ) : dueDays !== null && dueDays >= 0 ? (
                      <p className="text-xs text-muted-foreground">{ts('due_date_terms', { days: dueDays })}</p>
                    ) : null}
                  </div>
                  <div className="space-y-2">
                    <Label>{ts('received_date_label')}</Label>
                    <Input
                      type="date"
                      {...register('received_date')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    <p className="text-xs text-muted-foreground">{ts('received_date_help')}</p>
                    {errors.received_date && (
                      <p className="text-sm text-destructive">{errors.received_date.message}</p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </EditorSection>

          {/* ===== Detaljer: chips, or the fields when something is unusual ===== */}
          {detailsExpanded ? (
            <EditorSection id="invoice-editor-details" label={tForm('details_title')} aside={detailsAside}>
              <div className="grid gap-4 sm:grid-cols-2">
                {!isSelfBilled && (
                  <div className="space-y-2">
                    <Label htmlFor="invoice_date" className={FIELD_LABEL_CLASS}>
                      {isQuoteDoc ? tForm('quote_date_label') : t('invoice_date_label')}
                    </Label>
                    <Input
                      id="invoice_date"
                      type="date"
                      {...register('invoice_date')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    {errors.invoice_date ? (
                      <p className="text-xs text-destructive">{errors.invoice_date.message}</p>
                    ) : dateLock ? (
                      <p className={FIELD_HINT_CLASS}>{tForm(`date_lock_${dateLock}`)}</p>
                    ) : dateFiledVat ? (
                      <p className={FIELD_HINT_CLASS}>
                        {tForm('date_filed_vat', { period: dateFiledVat.tax_period, date: formatDate(dateFiledVat.filed_on) })}
                      </p>
                    ) : null}
                  </div>
                )}
                {isQuoteDoc ? (
                  <div className="space-y-2">
                    <Label htmlFor="valid_until" className={FIELD_LABEL_CLASS}>
                      {t('valid_until_label')}
                    </Label>
                    <Input
                      id="valid_until"
                      type="date"
                      {...register('valid_until')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    {errors.valid_until ? (
                      <p className="text-xs text-destructive">{errors.valid_until.message}</p>
                    ) : validityDays !== null && validityDays >= 0 ? (
                      <p className={FIELD_HINT_CLASS}>{tForm('term_days', { days: validityDays })}</p>
                    ) : null}
                  </div>
                ) : isSelfBilled ? null : (
                  <div className="space-y-2">
                    <Label htmlFor="due_date" className={FIELD_LABEL_CLASS}>
                      {t('due_date_label')}
                    </Label>
                    <Input
                      id="due_date"
                      type="date"
                      {...register('due_date')}
                      aria-required="true"
                      className="tabular-nums"
                    />
                    {errors.due_date ? (
                      <p className="text-xs text-destructive">{errors.due_date.message}</p>
                    ) : dueDays !== null && dueDays >= 0 ? (
                      <p className={FIELD_HINT_CLASS}>{tForm('term_days', { days: dueDays })}</p>
                    ) : null}
                  </div>
                )}
                <div className="space-y-2">
                  <Label className={FIELD_LABEL_CLASS}>{t('currency_label')}</Label>
                  <Controller
                    name="currency"
                    control={control}
                    render={({ field }) => (
                      <Select value={field.value} onValueChange={(next) => handleCurrencyChange(next as Currency)}>
                        <SelectTrigger data-field="currency" className="tabular-nums" aria-label={t('currency_label')}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {currencies.map((currency) => (
                            <SelectItem key={currency} value={currency}>
                              {currency}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                </div>
                {!isSelfBilled && (
                  <div className="space-y-2">
                    <Label htmlFor="invoice-language" className={FIELD_LABEL_CLASS}>
                      {tForm('language_label')}
                    </Label>
                    <Input
                      id="invoice-language"
                      value={documentLanguage === 'en' ? tForm('language_en') : tForm('language_sv')}
                      readOnly
                      disabled
                    />
                    <p className={FIELD_HINT_CLASS}>
                      {tForm('language_from_customer')}
                      {selectedCustomer && (
                        <>
                          {' '}
                          <Link
                            href={`/customers/${selectedCustomer.id}`}
                            className="underline underline-offset-[3px] hover:text-foreground"
                          >
                            {tForm('language_change')}
                          </Link>
                        </>
                      )}
                    </p>
                  </div>
                )}
                {watchDocumentType === 'invoice' && !isSelfBilled && (deliveryOpen || watchDeliveryDate) && (
                  <div className="space-y-2">
                    <Label htmlFor="delivery_date" className={FIELD_LABEL_CLASS}>
                      {t('delivery_date_label')}
                    </Label>
                    <Input id="delivery_date" type="date" {...register('delivery_date')} className="tabular-nums" />
                    <p className={FIELD_HINT_CLASS}>{tForm('delivery_hint')}</p>
                  </div>
                )}
              </div>
              {/* Invoice-level default dims (kostnadsställe/projekt). */}
              {dimensionsEnabled && isInvoiceDoc && (defaultDimsOpen || hasDimensionValues(defaultDims)) && (
                <div className="mt-4">
                  <LineDimensionFields dimensions={defaultDims} onChange={setDefaultDimension} />
                </div>
              )}
              {(() => {
                const adds: Array<{ key: string; label: string; onClick: () => void }> = []
                if (watchDocumentType === 'invoice' && !isSelfBilled && !deliveryOpen && !watchDeliveryDate) {
                  adds.push({ key: 'delivery', label: t('delivery_date_label'), onClick: () => focusSettingsField('delivery_date') })
                }
                if (dimensionsEnabled && isInvoiceDoc && !defaultDimsOpen && !hasDimensionValues(defaultDims)) {
                  adds.push({ key: 'dims', label: tForm('dimensions_label'), onClick: () => setDefaultDimsOpen(true) })
                }
                return adds.length > 0 ? (
                  <div className="mt-3 flex flex-wrap gap-4">
                    {adds.map((add) => (
                      <button key={add.key} type="button" className={ADD_ROW_LINK_CLASS} onClick={add.onClick}>
                        + {add.label}
                      </button>
                    ))}
                  </div>
                ) : null
              })()}
              {watchCurrency !== 'SEK' && (
                <p className={cn(FIELD_HINT_CLASS, 'mt-3')}>
                  {pdf.exchangeRate
                    ? tForm(pdf.exchangeRateDate ? 'rate_line' : 'rate_line_no_date', {
                        rate: pdf.exchangeRate.toLocaleString(locale === 'en' ? 'en-GB' : 'sv-SE', {
                          maximumFractionDigits: 4,
                        }),
                        currency: watchCurrency,
                        date: pdf.exchangeRateDate ?? '',
                      })
                    : tForm('rate_pending')}
                </p>
              )}
            </EditorSection>
          ) : (
            <DetailsChips
              chips={detailsChips}
              isQuote={isQuoteDoc}
              today={todayIso}
              onSelect={handleDetailsChip}
            />
          )}

          {/* ===== Rader ===== */}
          <EditorSection
            label={tForm('rows_title')}
            aside={productRowCount > 0 ? t('rows_count', { count: productRowCount }) : null}
          >
            <div ref={entryRootRef} className={cn('relative', ROWS_CONTAINER_CLASS)}>
              {/* relative: the rows' absolutely placed helpers stay inside the
                  scroller instead of widening the page on a phone. */}
              <div className="relative overflow-x-auto">
                <div>
                  {/* Header row: offset by the drag-grip gutter (w-8). */}
                  <div className="pl-8">
                    {/* Each head's text edge meets its cell's: the same
                        box (border and padding) as the field under it. */}
                    <div className={cn(rowGridClass, 'border-b-hairline pb-2 text-xs text-muted-foreground')}>
                      <div className={cn(ROW_HEAD_INPUT_CLASS, ROW_CELL_DESCRIPTION_CLASS)}>{t('description_label')}</div>
                      {/* Antal over the quantity, not over the unit picker
                          beside it: the head takes the Antal and Enhet cell's
                          shape (QTY_UNIT_CELL_CLASS, the input's pl-2 pr-1),
                          with an invisible copy of the unit picker's trigger
                          (px-1, gap-1, the 12px chevron and the row's mr-1)
                          holding Enhet's place, headless. */}
                      <div className="flex items-center border border-transparent">
                        <span className="min-w-0 flex-1 whitespace-nowrap pl-2 pr-1 text-right">{t('quantity_label')}</span>
                        <span aria-hidden="true" className="invisible mr-1 inline-flex shrink-0 items-center gap-1 px-1 text-[13px] leading-4">
                          {headUnit}
                          <ChevronDownIcon className="h-3 w-3 shrink-0" />
                        </span>
                      </div>
                      <div className={cn(ROW_HEAD_INPUT_CLASS, 'text-right')}>{t('unit_price_label')}</div>
                      {showVatColumn && <div className="px-2">{t('vat_label')}</div>}
                      {/* The Avdrag picker and the amount pad px-1. */}
                      {showDeductionColumn && <div className="px-1">{tForm('deduction_column')}</div>}
                      <div className={cn('px-1 text-right', ROW_CELL_AMOUNT_CLASS)}>{t('amount_label')}</div>
                      <div className={ROW_CELL_MENU_CLASS} />
                    </div>
                  </div>

                  <Reorder.Group as="div" axis="y" values={fields} onReorder={handleItemsReorder}>
                    {fields.map((field, index) => {
                      const item = watchItems[index]
                      const isTextRow = item?.line_type === 'text'
                      const rowDescription = item?.description?.trim()
                      const removeLabel = t('remove_row_aria_named', {
                        description: rowDescription || t('row_label', { index: index + 1 }),
                      })
                      if (isTextRow) {
                        return (
                          <SortableRow
                            key={field.id}
                            value={field}
                            handleLabel={t('drag_handle_aria')}
                            disabled={fields.length === 1}
                          >
                            <div
                              id={`invoice-editor-row-${index}`}
                              className={cn('group border-b-hairline', settleIndex === index && 'row-settle')}
                            >
                              <div className="flex items-center gap-1 py-1">
                                <AutoGrowTextarea
                                  {...register(`items.${index}.description`)}
                                  placeholder={t('text_row_placeholder')}
                                  aria-label={t('text_row_label')}
                                  className={cn(CELL_INPUT_CLASS, 'w-full italic text-muted-foreground')}
                                />
                                <span className={cn('flex items-center', HOVER_REVEAL_CLASS)}>
                                  <button
                                    type="button"
                                    className={cn(ROW_ICON_BUTTON_CLASS, 'hover:text-destructive')}
                                    onClick={() => remove(index)}
                                    aria-label={removeLabel}
                                  >
                                    <XMarkIcon className="h-4 w-4" />
                                  </button>
                                </span>
                              </div>
                            </div>
                          </SortableRow>
                        )
                      }

                      const lineTotal = computeLineNet(
                        item?.quantity || 0,
                        item?.unit_price || 0,
                        item?.discount_percent,
                      )
                      const rowErrors = errors.items?.[index]
                      const rowErrorMsg =
                        rowErrors?.description?.message ??
                        rowErrors?.quantity?.message ??
                        rowErrors?.unit?.message ??
                        (rowErrors?.unit_price ? t('validation_price_invalid') : undefined)
                      const articleStripOpen = articlePickerRows.has(index)
                      // Each option's strip opens from the row menu or its
                      // badge, and by itself only when it carries an error.
                      const accountStripOpen =
                        isInvoiceDoc && (accountOverrideRows.has(index) || Boolean(rowErrors?.revenue_account))
                      // Not offered for a received självfaktura: the self-billed
                      // endpoint's reduced item shape carries no discount, so a
                      // previewed rebate would silently book gross.
                      const discountStripOpen =
                        !isSelfBilled && (discountRows.has(index) || Boolean(rowErrors?.discount_percent))
                      const dimensionStripOpen =
                        dimensionsEnabled && isInvoiceDoc && dimensionOverrideRows.has(index)
                      const accrualStripOpen =
                        canUseAccrual &&
                        item?.accrual_balance_account != null &&
                        (accrualRows.has(index) || Boolean(rowErrors?.accrual_period_end))
                      const canSaveAsArticle = canWrite && !item?.article_id && Boolean(rowDescription)
                      const articleAccount = item?.article_id
                        ? articles.find((a) => a.id === item.article_id)?.revenue_account ?? null
                        : null
                      const articleType = item?.article_id
                        ? articles.find((a) => a.id === item.article_id)?.type ?? null
                        : null
                      // What the PDF does with the row: its quantity cell
                      // reads "Bara belopp" exactly when the PDF leaves it out.
                      const amountOnlyShown = item ? printsAmountOnly(item, watchDocumentType, articleType) : false
                      // Turning it off is always offered; turning it on only
                      // where the PDF would print it.
                      const amountOnlyOffered =
                        item?.amount_only === true ||
                        (watchDocumentType !== 'delivery_note' && (item ? canMarkAmountOnly(item, articleType) : false))
                      const rowAccount = ownRowAccount(item)
                      // Under a registration a choice only where it has more than one account for the sale.
                      const rowAccountNumbers = registrationVat
                        ? registrationRowChoices(registrationVat.sale, item?.vat_rate ?? vatRatePlan.defaultRate)
                        : null
                      const accountOffered = rowAccountNumbers === null || rowAccountNumbers.length > 1
                      const badges = item
                        ? rowOptionBadges({ ...item, revenue_account: rowAccount }, {
                            articleAccount: registrationVat ? null : articleAccount,
                            isSelfBilled,
                            isInvoiceDoc,
                            dimensionsEnabled,
                            canUseAccrual,
                          })
                        : []
                      const badgeOpen = (badge: RowBadge) =>
                        badge.kind === 'discount'
                          ? discountStripOpen
                          : badge.kind === 'account'
                            ? accountStripOpen
                            : badge.kind === 'accrual'
                              ? accrualStripOpen
                              : dimensionStripOpen
                      const toggleBadge = (badge: RowBadge) => {
                        if (badge.kind === 'discount') toggleStripOpen(setDiscountRows, index)
                        else if (badge.kind === 'account') toggleStripOpen(setAccountOverrideRows, index)
                        else if (badge.kind === 'accrual') toggleStripOpen(setAccrualRows, index)
                        else toggleStripOpen(setDimensionOverrideRows, index)
                      }
                      const badgeLabel = (badge: RowBadge) =>
                        badge.kind === 'discount'
                          ? tForm('badge_discount', { percent: badge.percent })
                          : badge.kind === 'account'
                            ? tForm('badge_account', { account: badge.account })
                            : badge.kind === 'accrual'
                              ? badge.months !== null
                                ? tForm('badge_accrual_months', { months: badge.months })
                                : tForm('badge_accrual')
                              : tForm('badge_dimensions', { dims: badge.dims })
                      const deductionOptions: Array<'none' | DeductionType> = deductionsAvailable
                        ? ['none', 'rot', 'rut', 'gron_teknik']
                        : item?.deduction_type
                          ? ['none', item.deduction_type]
                          : ['none']
                      const canChangeVatInMenu =
                        vatRegistered && !showVatColumn && !vatRatePlan.isPickerLocked && vatRatePlan.options.length > 1
                      // Pris inkl. moms: the figures show while the row still
                      // carries the à-pris the typed price gave.
                      const inclVatEntry = inclVatOffered ? inclVatPrices.get(field.id) : undefined
                      const inclVatPrice = inclVatEntry ? parseInclVatPrice(inclVatEntry.text) : null
                      const inclVatRead =
                        inclVatPrice !== null
                          ? inclVatReadout({
                              priceInclVat: inclVatPrice,
                              quantity: Number(item?.quantity),
                              vatRatePercent: rowVatRate(item),
                              discountPercent: item?.discount_percent,
                            })
                          : null
                      const inclVatFigures =
                        inclVatRead && inclVatRead.unitPriceExclVat === Number(item?.unit_price) ? inclVatRead : null

                      return (
                        <SortableRow
                          key={field.id}
                          value={field}
                          handleLabel={t('drag_handle_aria')}
                          disabled={fields.length === 1}
                        >
                          <div
                            id={`invoice-editor-row-${index}`}
                            className={cn('group border-b-hairline', settleIndex === index && 'row-settle')}
                          >
                            <div className={cn(rowGridClass, 'py-1')}>
                              <div className={cn('min-w-0', ROW_CELL_DESCRIPTION_CLASS)}>
                                <AutoGrowTextarea
                                  {...register(`items.${index}.description`)}
                                  placeholder={t('description_placeholder')}
                                  aria-label={t('description_label')}
                                  aria-invalid={rowErrors?.description ? true : undefined}
                                  className={cn(
                                    CELL_INPUT_CLASS,
                                    'w-full',
                                    rowErrors?.description && 'border-destructive',
                                  )}
                                />
                                {/* Every option set from the row menu shows
                                    here, so the menu is never the only sign;
                                    a badge folds its strip open or shut. */}
                                {badges.length > 0 && (
                                  <div className="flex flex-wrap gap-1 px-2 pb-1">
                                    {badges.map((badge) => (
                                      <button
                                        key={badge.kind}
                                        type="button"
                                        className={cn(badgeVariants({ variant: 'secondary' }), 'cursor-pointer tabular-nums hover:bg-secondary/60')}
                                        aria-expanded={badgeOpen(badge)}
                                        onClick={() => toggleBadge(badge)}
                                      >
                                        {badgeLabel(badge)}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              {/* Antal and Enhet: one cell. The picker lists
                                  every suggested unit and takes free text
                                  under "Annan enhet": any unit the API stores
                                  (an article imported as "pkt") stays
                                  pickable and renders as itself. */}
                              {amountOnlyShown ? (
                                <div className="flex items-center justify-end px-2 text-[13px] text-muted-foreground">
                                  {t('amount_only_cell')}
                                </div>
                              ) : (
                              <div
                                className={cn(
                                  QTY_UNIT_CELL_CLASS,
                                  (rowErrors?.quantity || rowErrors?.unit) && 'border-destructive',
                                )}
                              >
                                <Controller
                                  name={`items.${index}.quantity`}
                                  control={control}
                                  render={({ field: quantityField }) => (
                                    <RowNumberInput
                                      ref={quantityField.ref}
                                      name={quantityField.name}
                                      value={quantityField.value}
                                      onValueChange={(value) => {
                                        quantityField.onChange(value)
                                        followQuantity(index)
                                      }}
                                      onBlur={quantityField.onBlur}
                                      aria-label={t('quantity_label')}
                                      aria-invalid={rowErrors?.quantity ? true : undefined}
                                      className={cn(QTY_UNIT_INPUT_CLASS, 'w-0 flex-1 pl-2 pr-1 text-right')}
                                    />
                                  )}
                                />
                                <Controller
                                  name={`items.${index}.unit`}
                                  control={control}
                                  render={({ field: unitField }) => (
                                    <UnitPicker
                                      ref={unitField.ref}
                                      name={unitField.name}
                                      value={unitField.value}
                                      onChange={(unit) => {
                                        unitField.onChange(unit)
                                        followQuantity(index)
                                      }}
                                      onBlur={unitField.onBlur}
                                      defaultOpen={unitPickerOpenRow === index}
                                      data-cell="unit"
                                      aria-label={t('unit_label')}
                                      invalid={Boolean(rowErrors?.unit)}
                                      // The cell rings on focus-within; a
                                      // second ring inside it would double up.
                                      className="mr-1 focus-visible:bg-secondary focus-visible:ring-0"
                                    />
                                  )}
                                />
                              </div>
                              )}
                              <Controller
                                name={`items.${index}.unit_price`}
                                control={control}
                                render={({ field: priceField }) => (
                                  <RowNumberInput
                                    ref={priceField.ref}
                                    name={priceField.name}
                                    value={priceField.value}
                                    onValueChange={(price) => {
                                      markPriceTyped(field.id)
                                      priceField.onChange(price)
                                    }}
                                    onBlur={priceField.onBlur}
                                    aria-label={t('unit_price_label')}
                                    aria-invalid={rowErrors?.unit_price ? true : undefined}
                                    aria-describedby={`invoice-line-price-note-${index}`}
                                    className={cn(
                                      CELL_INPUT_CLASS,
                                      'w-full text-right tabular-nums',
                                      rowErrors?.unit_price && 'border-destructive',
                                    )}
                                  />
                                )}
                              />
                              {showVatColumn && (
                                <Controller
                                  name={`items.${index}.vat_rate`}
                                  control={control}
                                  render={({ field: vatField }) => (
                                    <Select
                                      value={String(vatField.value ?? 25)}
                                      onValueChange={(v) => vatField.onChange(Number(v))}
                                      disabled={vatRatePlan.isPickerLocked}
                                    >
                                      <SelectTrigger
                                        data-cell="vat_rate"
                                        className={CELL_SELECT_TRIGGER_CLASS}
                                        aria-label={t('vat_label')}
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {/* The lawful set, not the default one: a
                                            foreign business customer gets 0% first
                                            (and preselected) plus 25/12/6 for the
                                            supplies taxed where they are performed. */}
                                        {vatRatePlan.options.map((opt) => (
                                          <SelectItem key={opt.rate} value={String(opt.rate)}>
                                            {vatRateLabel(opt, locale)}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  )}
                                />
                              )}
                              {showDeductionColumn && (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <button
                                      type="button"
                                      data-cell="deduction"
                                      className={cn(DEDUCTION_CELL_CLASS, !item?.deduction_type && 'text-muted-foreground')}
                                      aria-label={tForm('deduction_column_aria')}
                                    >
                                      {item?.deduction_type === 'rot'
                                        ? 'ROT'
                                        : item?.deduction_type === 'rut'
                                          ? 'RUT'
                                          : item?.deduction_type === 'gron_teknik'
                                            ? tForm('deduction_short_gron')
                                            : tForm('deduction_short_none')}
                                      <ChevronDownIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                    </button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuLabel>{t('deduction_menu_label')}</DropdownMenuLabel>
                                    <DropdownMenuRadioGroup
                                      value={item?.deduction_type ?? 'none'}
                                      onValueChange={(v) => setRowDeduction(index, v === 'none' ? null : (v as DeductionType))}
                                    >
                                      {deductionOptions.map((option) => (
                                        <DropdownMenuRadioItem key={option} value={option} className="py-2">
                                          {option === 'none'
                                            ? t('deduction_none')
                                            : option === 'rot'
                                              ? t('deduction_rot')
                                              : option === 'rut'
                                                ? t('deduction_rut')
                                                : t('deduction_gron_teknik')}
                                        </DropdownMenuRadioItem>
                                      ))}
                                    </DropdownMenuRadioGroup>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              )}
                              <div className={cn('whitespace-nowrap px-1 text-right text-[13px] tabular-nums', ROW_CELL_AMOUNT_CLASS)}>
                                {formatCurrency(lineTotal, watchCurrency)}
                              </div>
                              <span className={cn('flex items-center justify-end', HOVER_REVEAL_CLASS, ROW_CELL_MENU_CLASS)}>
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <button type="button" className={ROW_ICON_BUTTON_CLASS} aria-label={t('row_actions_aria')}>
                                      <EllipsisVerticalIcon className="h-4 w-4" />
                                    </button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" className="min-w-56">
                                    <DropdownMenuItem onSelect={() => toggleArticlePicker(index)} className="py-2">
                                      <CubeIcon className="h-4 w-4" />
                                      {t('row_menu_pick_article')}
                                    </DropdownMenuItem>
                                    {canSaveAsArticle && (
                                      <DropdownMenuItem
                                        onSelect={() => void saveLineAsArticle(index)}
                                        disabled={savingArticleIndex === index}
                                        className="py-2"
                                      >
                                        <PlusIcon className="h-4 w-4" />
                                        {t('save_as_article')}
                                      </DropdownMenuItem>
                                    )}
                                    {!isSelfBilled && (
                                      <>
                                        <DropdownMenuSeparator />
                                        {/* A row that prints its amount only
                                            has no discount: the amount is
                                            then its unit price. */}
                                        {item?.amount_only !== true && (
                                          <DropdownMenuItem onSelect={() => toggleDiscount(index)} className="py-2">
                                            <PercentBadgeIcon className="h-4 w-4" />
                                            {discountRows.has(index) || hasLineDiscount(item?.discount_percent)
                                              ? t('row_menu_remove_discount')
                                              : t('row_menu_add_discount')}
                                          </DropdownMenuItem>
                                        )}
                                        {amountOnlyOffered && (
                                          <DropdownMenuItem onSelect={() => toggleAmountOnly(index)} className="py-2">
                                            {item?.amount_only === true
                                              ? t('row_menu_amount_only_off')
                                              : t('row_menu_amount_only_on')}
                                          </DropdownMenuItem>
                                        )}
                                        {inclVatOffered && (
                                          <DropdownMenuItem onSelect={() => toggleInclVatPrice(field.id, index)} className="py-2">
                                            {inclVatEntry ? t('row_menu_price_incl_vat_off') : t('row_menu_price_incl_vat_on')}
                                          </DropdownMenuItem>
                                        )}
                                      </>
                                    )}
                                    {/* Ändra moms: with the Moms column hidden
                                        (every row on the default), a rate is
                                        changed here; a different rate then
                                        brings the column in. */}
                                    {canChangeVatInMenu && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuLabel>{tForm('row_menu_change_vat')}</DropdownMenuLabel>
                                        <DropdownMenuRadioGroup
                                          value={String(item?.vat_rate ?? vatRatePlan.defaultRate)}
                                          onValueChange={(v) =>
                                            setValue(`items.${index}.vat_rate`, Number(v), { shouldDirty: true })
                                          }
                                        >
                                          {vatRatePlan.options.map((opt) => (
                                            <DropdownMenuRadioItem key={opt.rate} value={String(opt.rate)} className="py-2">
                                              {vatRateLabel(opt, locale)}
                                            </DropdownMenuRadioItem>
                                          ))}
                                        </DropdownMenuRadioGroup>
                                      </>
                                    )}
                                    {canUseAccrual && !item?.deduction_type && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => toggleAccrual(index)} className="py-2">
                                          <CalendarDaysIcon className="h-4 w-4" />
                                          {item?.accrual_balance_account != null
                                            ? ta('row_menu_remove')
                                            : ta('row_menu_add')}
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                    {isInvoiceDoc && accountOffered && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => toggleAccountOverride(index)} className="py-2">
                                          <BuildingLibraryIcon className="h-4 w-4" />
                                          {(accountOverrideRows.has(index) || rowAccount)
                                            ? t('row_menu_remove_account')
                                            : t('row_menu_set_account')}
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                    {dimensionsEnabled && isInvoiceDoc && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => toggleItemDimensions(index)} className="py-2">
                                          <HashtagIcon className="h-4 w-4" />
                                          {(dimensionOverrideRows.has(index) || hasDimensionValues(item?.dimensions))
                                            ? t('row_menu_remove_dimensions')
                                            : t('row_menu_set_dimensions')}
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onSelect={() => remove(index)}
                                      className="py-2 text-destructive focus:text-destructive"
                                      aria-label={removeLabel}
                                    >
                                      <TrashIcon className="h-4 w-4" />
                                      {tForm('row_menu_remove_row')}
                                    </DropdownMenuItem>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </span>
                            </div>

                            {rowErrorMsg && <p className="px-2 pb-2 text-xs text-destructive">{rowErrorMsg}</p>}
                            <ArticlePriceNote
                              id={`invoice-line-price-note-${index}`}
                              article={articles.find((a) => a.id === item?.article_id)}
                              price={item?.unit_price}
                              currency={watchCurrency}
                              className="px-2 pb-2"
                            />
                            {savingArticleIndex === index && (
                              <div className="flex items-center gap-1 px-2 pb-2 text-xs text-muted-foreground">
                                <SpinnerIcon className="h-3 w-3 animate-spin" aria-hidden="true" />
                                {t('save_as_article')}
                              </div>
                            )}

                            {/* Article re-link strip (row ⋮ menu): article
                                selection stays reachable on every committed
                                row; "Egen rad" detaches the link. */}
                            {articleStripOpen && (
                              <div className="max-w-sm px-2 pb-3">
                                <Label className="mb-1 block text-xs text-muted-foreground">{t('article_label')}</Label>
                                <Controller
                                  name={`items.${index}.article_id`}
                                  control={control}
                                  render={({ field: articleField }) => (
                                    <ArticleCombobox
                                      value={articleField.value ?? null}
                                      articles={articles}
                                      onChange={(v) => {
                                        applyArticle(index, v)
                                        toggleArticlePicker(index)
                                      }}
                                      freeTextLabel={t('article_free_text')}
                                      placeholder={t('article_placeholder')}
                                      emptyLabel={t('article_search_empty')}
                                      ariaLabel={t('article_label')}
                                    />
                                  )}
                                />
                              </div>
                            )}

                            {/* Rabatt strip: opened via the ⋮ menu or the
                                row's Rabatt badge. */}
                            {discountStripOpen && (
                              <div className="px-2 pb-3">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Label
                                    htmlFor={`invoice-line-discount-${index}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {t('discount_label')}
                                  </Label>
                                  <div className="flex items-center gap-1">
                                    <Input
                                      id={`invoice-line-discount-${index}`}
                                      type="number"
                                      step="0.01"
                                      min={0}
                                      max={100}
                                      inputMode="decimal"
                                      placeholder="0"
                                      className="h-8 w-24 text-right tabular-nums"
                                      aria-label={t('discount_label')}
                                      aria-invalid={Boolean(rowErrors?.discount_percent) || undefined}
                                      {...register(`items.${index}.discount_percent`, {
                                        // valueAsNumber turns an emptied field into
                                        // NaN, which the schema rejects invisibly;
                                        // same pattern as labor_hours.
                                        setValueAs: (v) => {
                                          if (v === '' || v == null) return null
                                          const n = Number(v)
                                          return Number.isFinite(n) ? n : null
                                        },
                                      })}
                                    />
                                    <span className="text-xs text-muted-foreground">%</span>
                                  </div>
                                  {hasLineDiscount(item?.discount_percent) && (
                                    <span className="text-xs tabular-nums text-muted-foreground">
                                      &minus;{formatCurrency(
                                        multiplyOre(item?.quantity || 0, item?.unit_price || 0) - lineTotal,
                                        watchCurrency,
                                      )}
                                    </span>
                                  )}
                                </div>
                                {rowErrors?.discount_percent && (
                                  <p className="mt-1 text-sm text-destructive">
                                    {rowErrors.discount_percent.message}
                                  </p>
                                )}
                              </div>
                            )}

                            {/* Pris inkl. moms strip (⋮ menu): the price typed
                                including VAT gives the row's à-pris. */}
                            {inclVatEntry && (
                              <div className="px-2 pb-3">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Label
                                    htmlFor={`invoice-line-incl-vat-${index}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {t('price_incl_vat_label')}
                                  </Label>
                                  <Input
                                    id={`invoice-line-incl-vat-${index}`}
                                    type="text"
                                    inputMode="decimal"
                                    autoComplete="off"
                                    autoFocus
                                    className="h-8 w-32 text-right tabular-nums"
                                    value={inclVatEntry.text}
                                    onChange={(e) => handleInclVatPriceChange(field.id, index, e.target.value)}
                                  />
                                  {inclVatFigures && (
                                    <span className="text-xs tabular-nums text-muted-foreground">
                                      {t('price_incl_vat_result', {
                                        unit: formatCurrency(inclVatFigures.unitPriceExclVat, watchCurrency),
                                        total: formatCurrency(inclVatFigures.lineTotalInclVat, watchCurrency),
                                      })}
                                    </span>
                                  )}
                                </div>
                                {inclVatFigures?.differs && (
                                  <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                                    {t('price_incl_vat_rounding', {
                                      rounded: formatCurrency(inclVatFigures.roundedLineTotal, watchCurrency),
                                      typed: formatCurrency(inclVatFigures.typedLineTotal, watchCurrency),
                                    })}
                                  </p>
                                )}
                              </div>
                            )}

                            {/* Periodisering (förutbetald intäkt 29xx, upplupen
                                intäkt 17xx): activated via the row's ⋮ menu. */}
                            {accrualStripOpen && (
                              <div className="px-2 pb-3">
                                <AccrualPeriodControl
                                  direction="revenue"
                                  /* Entity type picks the regelverk the
                                     5 000 kr hint cites: K1 for enskild
                                     firma, K2 for aktiebolag. */
                                  entityType={company?.entity_type}
                                  amount={lineTotal}
                                  /* The customer-invoice editor carries no FX rate
                                     (the form has no exchange_rate field), so the
                                     currency alone is passed: it keeps the preview
                                     honest and suppresses the SEK-only K2 hint on
                                     foreign-currency lines. */
                                  currency={watchCurrency}
                                  invoiceDate={watchInvoiceDate}
                                  idPrefix={`accrual-invoice-${index}`}
                                  value={{
                                    start: item?.accrual_period_start ?? '',
                                    end: item?.accrual_period_end ?? '',
                                    balanceAccount:
                                      item?.accrual_balance_account || DEFAULT_DEFERRED_REVENUE_ACCOUNT,
                                  }}
                                  onChange={(next) => {
                                    setValue(`items.${index}.accrual_period_start`, next.start, { shouldDirty: true })
                                    setValue(`items.${index}.accrual_period_end`, next.end, { shouldDirty: true })
                                    setValue(`items.${index}.accrual_balance_account`, next.balanceAccount, { shouldDirty: true })
                                  }}
                                  onRemove={() => toggleAccrual(index)}
                                  onApplyToAll={
                                    accrualCopyTargets(watchItems, index, acceptsAccrual).length > 0
                                      ? (value) => applyAccrualToAllRows(index, value)
                                      : undefined
                                  }
                                />
                                {errors.items?.[index]?.accrual_period_end && (
                                  <p className="mt-1 text-sm text-destructive">
                                    {errors.items[index].accrual_period_end?.message}
                                  </p>
                                )}
                              </div>
                            )}

                            {/* Optional posting-account override (engångsartikel). */}
                            {accountStripOpen && (
                              <div className="px-2 pb-3">
                                <div className="max-w-sm space-y-1">
                                  <Label className="text-xs text-muted-foreground">{t('revenue_account_label')}</Label>
                                  <Controller
                                    name={`items.${index}.revenue_account`}
                                    control={control}
                                    render={({ field: accountField }) => (
                                      <AccountCombobox
                                        value={registrationVat ? (rowAccount ?? '') : (accountField.value ?? '')}
                                        accounts={
                                          rowAccountNumbers
                                            ? activeAccounts.filter(({ account_number }) =>
                                                rowAccountNumbers.includes(account_number),
                                              )
                                            : postingAccounts
                                        }
                                        onChange={(v) => accountField.onChange(v || null)}
                                      />
                                    )}
                                  />
                                  {errors.items?.[index]?.revenue_account && (
                                    <p className="text-sm text-destructive">
                                      {errors.items[index].revenue_account?.message}
                                    </p>
                                  )}
                                </div>
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {registrationVat ? tForm('registration_account_hint') : t('revenue_account_hint')}
                                </p>
                              </div>
                            )}

                            {/* Per-item dimensions override (row ⋮ menu). */}
                            {dimensionStripOpen && (
                              <div className="px-2 pb-3">
                                <div className="max-w-md">
                                  <LineDimensionFields
                                    dimensions={item?.dimensions ?? undefined}
                                    onChange={(dimNo, code) => updateItemDimension(index, dimNo, code)}
                                    inputClassName="h-8"
                                  />
                                </div>
                                {hasDimensionValues(defaultDims) && (
                                  <p className="mt-1 text-xs text-muted-foreground">
                                    {t('row_dimensions_inherit_hint', { dims: compactDimensions(defaultDims) })}
                                  </p>
                                )}
                              </div>
                            )}
                          </div>
                        </SortableRow>
                      )
                    })}
                  </Reorder.Group>

                  {/* Unified entry row: never part of the field array until
                      committed (sort_order and the index-keyed override sets
                      stay stable). Ghost cells preview the append defaults. */}
                  <div className="flex">
                    <div className="w-8 shrink-0" aria-hidden="true" />
                    <div className={cn(rowGridClass, 'flex-1 border-b-hairline py-1')}>
                      <input
                        ref={entryInputRef}
                        value={entryQuery}
                        onChange={(e) => {
                          setEntryQuery(e.target.value)
                          setEntryActiveIdx(-1)
                          if (!entryOpen) setEntryOpen(true)
                        }}
                        onFocus={() => setEntryOpen(true)}
                        onBlur={(e) => {
                          // Never close while focus stays inside the entry row
                          // and its popover: a tap on a suggestion or a ghost
                          // cell would otherwise unmount its own target before
                          // the commit ran (issue #2447). relatedTarget is
                          // null on several touch browsers, hence the
                          // activeElement re-check after the delay.
                          const next = e.relatedTarget as Node | null
                          if (next && entryRootRef.current?.contains(next)) return
                          window.setTimeout(() => {
                            if (entryRootRef.current?.contains(document.activeElement)) return
                            setEntryOpen(false)
                            setEntryActiveIdx(-1)
                          }, 250)
                        }}
                        onKeyDown={handleEntryKeyDown}
                        onKeyUp={handleEntryKeyUp}
                        placeholder={t('entry_placeholder')}
                        // Labels the Android action key as the commit, instead
                        // of the newline the free-text field otherwise implies.
                        enterKeyHint="done"
                        autoComplete="off"
                        role="combobox"
                        aria-expanded={entryOpen}
                        aria-controls={entryOpen ? entryListId : undefined}
                        aria-autocomplete="list"
                        aria-activedescendant={
                          entryOpen && entryActiveIdx >= 0 && entryMatches[entryActiveIdx]
                            ? `${entryListId}-opt-${entryActiveIdx}`
                            : undefined
                        }
                        aria-label={t('entry_aria')}
                        aria-describedby={entryOpen ? `${entryListId}-hint` : undefined}
                        className={cn(CELL_INPUT_CLASS, 'w-full', ROW_CELL_DESCRIPTION_CLASS)}
                      />
                      {/* Ghost cells are tap targets (issues #2481, #2447): a
                          tap births the row and lands in that cell. tabIndex
                          -1 keeps Tab on the description input; pointerdown,
                          like the suggestion buttons, so the entry input's
                          blur never races the commit, and so touch and pen
                          fire it natively instead of waiting for a
                          synthesized mouse event that arrives too late. */}
                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={t('quantity_label')}
                          className={cn(ENTRY_GHOST_CLASS, 'w-0 flex-1 pr-1 text-right')}
                          onPointerDown={(e) => {
                            if (e.pointerType === 'mouse' && e.button !== 0) return
                            e.preventDefault()
                            commitEntryToCell(entryQuery.trim(), 'quantity')
                          }}
                        >
                          1
                        </button>
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={t('unit_label')}
                          className={cn(ENTRY_GHOST_CLASS, 'mr-1 inline-flex items-center gap-1 px-1')}
                          onPointerDown={(e) => {
                            if (e.pointerType === 'mouse' && e.button !== 0) return
                            e.preventDefault()
                            commitEntryToCell(entryQuery.trim(), 'unit')
                          }}
                        >
                          st
                          <ChevronDownIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </button>
                      </div>
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={t('unit_price_label')}
                        className={cn(ENTRY_GHOST_CLASS, 'w-full text-right')}
                        onPointerDown={(e) => {
                          if (e.pointerType === 'mouse' && e.button !== 0) return
                          e.preventDefault()
                          commitEntryToCell(entryQuery.trim(), 'unit_price')
                        }}
                      >
                        0
                      </button>
                      {showVatColumn && (
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={t('vat_label')}
                          className={cn(ENTRY_GHOST_CLASS, 'whitespace-nowrap')}
                          onPointerDown={(e) => {
                            if (e.pointerType === 'mouse' && e.button !== 0) return
                            e.preventDefault()
                            commitEntryToCell(entryQuery.trim(), 'vat_rate')
                          }}
                        >
                          {vatRatePlan.defaultRate} %
                        </button>
                      )}
                      {showDeductionColumn && <div />}
                      {/* What the ghost row would come to (1 at 0), in the
                          ghost look, so Belopp is never blank. */}
                      <div
                        aria-hidden="true"
                        className={cn('whitespace-nowrap px-1 text-right text-[13px] italic text-muted-foreground tabular-nums', ROW_CELL_AMOUNT_CLASS)}
                      >
                        {formatCurrency(0, watchCurrency)}
                      </div>
                      <div className={ROW_CELL_MENU_CLASS} />
                    </div>
                  </div>
                </div>
              </div>

              {/* Suggestion popover: anchored below the whole table wrap so it
                  never clips inside the horizontal scroll container. */}
              {entryOpen && (
                <div className={cn('absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden', POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS)}>
                  {/* The hint is a sibling of the listbox (listbox children
                      must be options); the input references it via
                      aria-describedby. */}
                  <div id={entryListId} role="listbox" className="max-h-72 overflow-y-auto">
                    {entryMatches.map((a, i) => (
                      <button
                        key={a.id}
                        id={`${entryListId}-opt-${i}`}
                        type="button"
                        role="option"
                        aria-selected={i === entryActiveIdx}
                        tabIndex={-1}
                        className={cn(
                          'flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left',
                          i === entryActiveIdx ? 'bg-secondary/60' : 'hover:bg-secondary/60',
                        )}
                        onPointerDown={(e) => {
                          // pointerdown, not mousedown: on touch the
                          // synthesized mouse event arrives after the blur
                          // has already unmounted this listbox (issue #2447).
                          if (e.pointerType === 'mouse' && e.button !== 0) return
                          e.preventDefault()
                          commitEntryArticle(a.id)
                        }}
                        onMouseEnter={() => setEntryActiveIdx(i)}
                      >
                        <span className="text-[13px]">
                          {a.article_number ? `${a.article_number}: ${a.name}` : a.name}
                        </span>
                        <span className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                          {formatCurrency(Number(a.price_excl_vat) || 0, (a.currency as Currency) || watchCurrency)}/{a.unit || 'st'} &middot; {a.vat_rate} %
                        </span>
                      </button>
                    ))}
                  </div>
                  <div
                    id={`${entryListId}-hint`}
                    className={cn(
                      'px-3 py-2 text-xs text-muted-foreground',
                      // Border only when a list renders above; alone it reads
                      // as a stray hairline at the top of the popover.
                      entryMatches.length > 0 && 'border-t-hairline',
                    )}
                  >
                    {entryMatches.length > 0 ? t('entry_hint_matches') : t('entry_hint_free')}
                  </div>
                </div>
              )}
            </div>

            {itemsRootMsg && <p className="mt-2 text-sm text-destructive">{itemsRootMsg}</p>}

            {/* The keyboard-free way into a row (issue #2447): Android has
                no Tab and an IME can eat Enter, so the entry row must also be
                reachable by tapping something that says so. */}
            <div className="mt-3 flex flex-wrap items-center gap-4">
              <button type="button" className={ADD_ROW_LINK_CLASS} onClick={addEntryRow}>
                + {t('add_row')}
              </button>
              {!isSelfBilled && (
                <button type="button" className={ADD_ROW_LINK_CLASS} onClick={addTextRow}>
                  + {t('add_text_row')}
                </button>
              )}
            </div>

            {/* ===== Summering: right under the rows; a följesedel has none ===== */}
            {watchDocumentType !== 'delivery_note' && (
              <dl className="ml-auto mt-6 grid w-full max-w-xs grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-1 text-[13px] tabular-nums">
                <dt className="text-muted-foreground">{t('subtotal_label')}</dt>
                <dd className="text-right">{formatCurrency(subtotal, watchCurrency)}</dd>
                {summaryVatLines.map((line) =>
                  line.kind === 'net' ? (
                    <Fragment key={`net-${line.rate}`}>
                      <dt className="text-muted-foreground">{t('net_at_rate', { rate: line.rate })}</dt>
                      <dd className="text-right">{formatCurrency(line.amount, watchCurrency)}</dd>
                    </Fragment>
                  ) : (
                    <Fragment key={`vat-${line.rate ?? 'none'}`}>
                      <dt className="text-muted-foreground">
                        {line.rate === null ? t('vat_label_short') : t('vat_at_rate', { rate: line.rate })}
                        {line.reason && ` · ${tShell(`vat_zero_reason_${line.reason}`)}`}
                      </dt>
                      <dd className="text-right">{formatCurrency(line.amount, watchCurrency)}</dd>
                    </Fragment>
                  ),
                )}
                {/* Öresavrundning, per invoice: only when the total has öre
                    to round (SEK). Display only: the invoice keeps its öre. */}
                {potentialRounding.applies && (
                  <>
                    <dt className="flex items-center gap-2 text-muted-foreground">
                      <label htmlFor="ore-rounding">{t('ore_rounding_label')}</label>
                      {!isSelfBilled && (
                        <Switch
                          id="ore-rounding"
                          checked={oreRounding}
                          onCheckedChange={setOreRounding}
                          aria-label={t('ore_rounding_label')}
                        />
                      )}
                    </dt>
                    <dd className="text-right">
                      {formatCurrency(displayRounding.applies ? displayRounding.roundingDelta : 0, watchCurrency)}
                    </dd>
                  </>
                )}
                {hasAnyDeduction && (
                  <>
                    <dt className="text-muted-foreground">{t('total_incl_vat_label')}</dt>
                    <dd className="text-right">{formatCurrency(total, watchCurrency)}</dd>
                    <dt className="text-muted-foreground">
                      {hasAnyGronTeknikLine ? t('deduction_summary_label_gron_teknik') : t('deduction_summary_label')}
                    </dt>
                    <dd className="text-right">&minus;{formatCurrency(deductionTotal, watchCurrency)}</dd>
                  </>
                )}
                {/* One row spanning both columns, so the rule above the total
                    is one unbroken line instead of two split by the gap. */}
                <div className="col-span-2 mt-2 flex items-baseline justify-between gap-6 border-t-hairline pt-2 font-display text-xl">
                  <dt>
                    {isInvoiceDoc || hasAnyDeduction ? t('to_pay_label') : isQuoteDoc ? tForm('sum_label') : t('total_label')}
                  </dt>
                  <dd className="text-right">{formatCurrency(displayedToPay, watchCurrency)}</dd>
                </div>
              </dl>
            )}
          </EditorSection>

          {/* ===== Skattereduktion: with the first deduction row ===== */}
          {isInvoiceDoc && hasAnyDeduction && (
            <EditorSection
              label={tForm('deduction_title')}
              aside={
                <span className="inline-flex items-center gap-2">
                  {deductionAside}
                  <HelpPopover>
                    <div className="space-y-2">
                      <p>{t('deduction_card_description')}</p>
                      {hasAnyRotRutLine && <p>{t('deduction_labor_only_warning')}</p>}
                      {hasAnyGronTeknikLine && <p>{t('deduction_gron_teknik_base_hint')}</p>}
                      {hasAnyRutSchablonLine && <p>{t('deduction_rut_schablon_hint')}</p>}
                    </div>
                  </HelpPopover>
                </span>
              }
            >
              {sharedBuyers && (
                <DeductionBuyersFields
                  rows={buyerRows}
                  state={sharedBuyers}
                  numberPlaceholder={(row) => {
                    if (row.id) return storedBuyerNumbers.get(row.id) ?? null
                    if (!isCustomerName(row.name, selectedCustomer?.name)) return null
                    return storedNumberIsCustomers ? storedPersonnummerMasked : customerMaskedPersonalNumber
                  }}
                  onChange={(rows) => setValue('deduction_buyers', rows, { shouldDirty: true })}
                  onRemove={(index) => {
                    const left = removeBuyer(buyerRows, index)
                    setValue('deduction_buyers', left.rows, { shouldDirty: true })
                    if (left.personnummer !== null) {
                      setValue('deduction_personnummer', left.personnummer, { shouldDirty: true })
                    }
                  }}
                />
              )}
              {(!sharedBuyers || hasAnyRotLine || hasAnyGronTeknikLine || offersOwnDeduction) && (
                <div className={cn('grid gap-4 sm:grid-cols-2', sharedBuyers && 'mt-4 border-t-hairline pt-4')}>
                  {!sharedBuyers && (
                    <div className="space-y-2">
                      <Label htmlFor="deduction_personnummer" className={FIELD_LABEL_CLASS}>
                        {t('deduction_personnummer_label')}
                      </Label>
                      <Input
                        id="deduction_personnummer"
                        placeholder={customerMaskedPersonalNumber ?? t('deduction_personnummer_placeholder')}
                        autoComplete="off"
                        {...register('deduction_personnummer')}
                      />
                      <p className={FIELD_HINT_CLASS}>
                        {/* Stored pn exists only as ciphertext: an empty field on
                            edit keeps it server-side instead of failing validation.
                            Otherwise, a kundkort with a personnummer covers an
                            empty field via the server-side fallback. */}
                        {initial?.deduction_personnummer_last4 || buyerRows[0]?.id
                          ? keptPersonnummerMasked
                            ? t('deduction_personnummer_kept_hint', { masked: keptPersonnummerMasked })
                            : t('deduction_personnummer_kept_hint_pending')
                          : customerHasPersonalNumber
                            ? t('deduction_personnummer_customer_hint')
                            : t('deduction_personnummer_hint')}
                      </p>
                      {isLedgerCurrency(watchCurrency) && (
                        <Button
                          type="button"
                          variant="link"
                          onClick={() =>
                            setValue(
                              'deduction_buyers',
                              startSharing(buyerRows, {
                                name: selectedCustomer?.customer_type === 'individual' ? selectedCustomer.name : '',
                                personnummer: watchPersonnummer ?? '',
                              }),
                              { shouldDirty: true },
                            )}
                        >
                          {t('deduction_buyers_share')}
                        </Button>
                      )}
                    </div>
                  )}
                  {(hasAnyRotLine || hasAnyGronTeknikLine) && (
                    <div className="space-y-2">
                      <Label htmlFor="deduction_housing_designation" className={FIELD_LABEL_CLASS}>
                        {t('deduction_housing_label')}
                      </Label>
                      <Input
                        id="deduction_housing_designation"
                        placeholder={t('deduction_housing_placeholder')}
                        {...register('deduction_housing_designation')}
                      />
                    </div>
                  )}
                  {offersOwnDeduction && (
                    <div className="space-y-2">
                      <Label htmlFor="deduction_amount" className={FIELD_LABEL_CLASS}>
                        {t('deduction_amount_label')}
                      </Label>
                      <Input
                        id="deduction_amount"
                        inputMode="numeric"
                        autoComplete="off"
                        maxLength={20}
                        className="text-right tabular-nums"
                        placeholder={formatWholeKr(fullDeduction)}
                        aria-invalid={ownDeductionProblem !== null || undefined}
                        aria-describedby="deduction_amount_hint"
                        {...register('deduction_amount')}
                      />
                      <p
                        id="deduction_amount_hint"
                        className={ownDeductionProblem ? 'text-sm text-destructive' : FIELD_HINT_CLASS}
                      >
                        {ownDeductionProblem
                          ? t(`deduction_amount_error_${ownDeductionProblem.code}`, { max: formatWholeKr(fullDeduction) })
                          : t('deduction_amount_hint')}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Per row: the arbetstyp (installation for grön teknik) and
                  the hours Skatteverket's claim needs. */}
              {deductionRowIndexes.map((index) => {
                const item = watchItems[index]
                const isGronTeknik = item?.deduction_type === 'gron_teknik'
                const options: ReadonlyArray<{ code: string; label: string }> = isGronTeknik
                  ? GRON_TEKNIK_WORK_TYPES
                  : item?.deduction_type === 'rot' ? ROT_WORK_TYPES : RUT_WORK_TYPES
                const workPlaceholder = isGronTeknik
                  ? t('deduction_gron_teknik_work_type_placeholder')
                  : t('deduction_work_type_placeholder')
                const amount = lineDeductions[index] ?? 0
                const hoursFromQuantity =
                  item?.labor_hours != null && defaultLaborHours(item) === item.labor_hours
                const rowErr = errors.items?.[index]
                return (
                  <div
                    key={fields[index]?.id ?? index}
                    id={`invoice-editor-deduction-${index}`}
                    className="mt-4 border-t-hairline pt-4"
                  >
                    {deductionRowIndexes.length > 1 && (
                      <p className="mb-2 truncate text-xs text-muted-foreground" data-ph-mask="">
                        {item?.description?.trim() || t('row_label', { index: index + 1 })}
                      </p>
                    )}
                    <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
                      <div className="min-w-0 space-y-2">
                        <Label className={FIELD_LABEL_CLASS}>
                          {isGronTeknik ? tForm('deduction_installation_label') : tForm('deduction_work_label')}
                        </Label>
                        <Controller
                          name={`items.${index}.work_type`}
                          control={control}
                          render={({ field: workField }) => (
                            <Select value={workField.value ?? ''} onValueChange={(v) => workField.onChange(v || null)}>
                              <SelectTrigger
                                aria-label={workPlaceholder}
                                aria-invalid={Boolean(rowErr?.work_type) || undefined}
                              >
                                <SelectValue placeholder={workPlaceholder} />
                              </SelectTrigger>
                              <SelectContent>
                                {options.map((w) => (
                                  <SelectItem key={w.code} value={w.code}>
                                    {w.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={`labor-hours-${index}`} className={FIELD_LABEL_CLASS}>
                          {t('deduction_hours_placeholder')}
                        </Label>
                        <Input
                          id={`labor-hours-${index}`}
                          type="number"
                          step="0.5"
                          inputMode="decimal"
                          className="text-right tabular-nums"
                          aria-invalid={Boolean(rowErr?.labor_hours) || undefined}
                          {...register(`items.${index}.labor_hours`, {
                            // valueAsNumber would override setValueAs and
                            // turn an emptied field into NaN, which the
                            // schema rejects with no visible error.
                            setValueAs: (v) => {
                              if (v === '' || v == null) return null
                              const n = Number(v)
                              return Number.isFinite(n) ? n : null
                            },
                            // A typed value is the user's: it stops following the quantity.
                            onChange: () => {
                              const id = fields[index]?.id
                              if (id) autoHoursRef.current.delete(id)
                            },
                          })}
                        />
                        {hoursFromQuantity && <p className={FIELD_HINT_CLASS}>{tForm('hours_from_quantity')}</p>}
                      </div>
                    </div>
                    {amount > 0 && (
                      <p className={cn(FIELD_HINT_CLASS, 'mt-2 tabular-nums')}>
                        {tForm('deduction_row_amount', { amount: formatCurrency(amount, watchCurrency) })}
                      </p>
                    )}
                    {(rowErr?.work_type || rowErr?.labor_hours || rowErr?.deduction_type) && (
                      <p className="mt-1 text-sm text-destructive">
                        {rowErr?.work_type?.message ?? rowErr?.labor_hours?.message ?? rowErr?.deduction_type?.message}
                      </p>
                    )}
                  </div>
                )
              })}

              {capWarnings.length > 0 && (
                <div className="mt-4 space-y-1 rounded-lg px-3 py-2 text-xs text-muted-foreground bg-control shadow-raised">
                  {capWarnings.map((w) => (
                    <p key={w}>{w}</p>
                  ))}
                </div>
              )}
            </EditorSection>
          )}

          {/* ===== Anteckning: one line that grows ===== */}
          <EditorSection
            label={tForm('note_title')}
            aside={isQuoteDoc ? tForm('note_aside_quote') : tForm('note_aside')}
          >
            <AutoGrowTextarea
              {...register('notes')}
              placeholder={tForm('note_placeholder')}
              aria-label={tForm('note_title')}
              className={NOTE_INPUT_CLASS}
            />
          </EditorSection>

          {/* ===== Design: for a company with more than the standard look ===== */}
          {!isSelfBilled && offeredDesigns.length > 0 && (
            <EditorSection label={tForm('design_title')}>
              <InvoiceDesignField
                value={watchDesignId}
                onChange={(designId) => setValue('invoice_design_id', designId, { shouldDirty: true })}
                labelClassName={FIELD_LABEL_CLASS}
              />
            </EditorSection>
          )}

          {/* ===== Betalning: one summary line, the panel behind "Ändra" ===== */}
          {paymentSummary && (
            <EditorSection
              id="invoice-editor-payment"
              label={tForm('payment_title')}
              aside={paymentOverridden ? tForm('payment_aside_invoice') : tForm('payment_aside_settings')}
            >
              <PaymentSummary
                parts={describeEditorPaymentSummary(paymentSummary)}
                missingDetails={paymentSummary.payeeMissing && !paymentSummary.storedAccountUsable}
                reason={paymentReason(paymentSummary, {
                  lang: documentLanguage,
                  showOcr: companySettings?.invoice_show_ocr ?? true,
                })}
                terms={paymentTermsTexts(companySettings, documentLanguage, {
                  lateInterestInvoice: initial?.is_late_interest_invoice === true,
                })}
                canEditCompany={isCompanyAdmin && canWrite}
                addForm={
                  addingPayee ? (
                    // The one click the company's bank accounts allow (the
                    // IBAN a bank connection knows) in front of the
                    // first-invoice form, which keeps its numbering fold.
                    <InvoicePaymentDetailsPanel
                      currency={watchCurrency as Currency}
                      canEditCompany={isCompanyAdmin && canWrite}
                      quiet
                      initialState={payeeState}
                      onSaved={async (fresh) => {
                        if (fresh) setPayeeState(fresh)
                        await handleBankSetupComplete()
                      }}
                      typedForm={
                        <BankDetailsSetupForm
                          onComplete={() => void handleBankSetupComplete()}
                          onCancel={() => {
                            setAddingPayee(false)
                            queuedIntentRef.current = null
                          }}
                        />
                      }
                    />
                  ) : null
                }
                onAddDetails={() => setAddingPayee(true)}
                foreignChoice={foreignChoice ? { ...foreignChoice, busy: choosingForeignPayee } : null}
                onChooseAccount={(id) => void chooseForeignPayee(id)}
                onOpenPanel={() => {
                  setPaymentPanelScope(isCompanyAdmin && canWrite ? 'all' : 'this')
                  setPaymentPanelOpen(true)
                }}
              />
            </EditorSection>
          )}

          {/* The status line lives under the preview; at narrow widths the
              form shows alone, so it follows the form there. A received
              självfaktura has no preview: it always sits here. */}
          {renderStatusLine(isSelfBilled ? '' : '@min-[900px]:hidden')}
        </div>
      </form>
      }
    />

      <SendConfirmDialog
        open={confirmIntent !== null}
        onOpenChange={(open) => {
          if (!open) closeConfirm()
        }}
        title={confirmTitle}
        rows={confirmRows}
        voucher={confirmVoucher}
        attachments={confirmAttachments}
        attachmentsChannel={confirmChannel === 'peppol' ? 'peppol' : 'email'}
        extra={
          <>
            {confirmPeppolTextRowsLeftOut > 0 && (
              <AttnLine>{tShell('confirm_peppol_text_rows_left_out', { count: confirmPeppolTextRowsLeftOut })}</AttnLine>
            )}
            {selectedCustomer && (confirmChannel === 'email' || (confirmChannel === 'manual' && !isPaidConfirm)) && (
              <NoMailDomainsNotice
                recipients={resolveInvoiceEmailRecipients({
                  to: selectedCustomer.email ?? '',
                  configuredCc: companySettings?.invoice_email_cc_addresses,
                  configuredBcc: companySettings?.invoice_email_bcc_addresses,
                  customerCc: selectedCustomer.invoice_email_cc_addresses,
                  customerBcc: selectedCustomer.invoice_email_bcc_addresses,
                  additionalCc: isCompanyAdmin ? extraCc : [],
                })}
                byHand={confirmChannel === 'manual'}
                onOpenCustomer={
                  isSubmitting || isContinuingSeries
                    ? undefined
                    : () => {
                        closeConfirm()
                        setIsEditCustomerOpen(true)
                      }
                }
              />
            )}
            {isPaidConfirm && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="paid-at-issue-account" className="text-[13px] font-normal">
                    {tShell('confirm_paid_account_label')}
                  </Label>
                  <Select value={paidAccount} onValueChange={setPaidAccountChoice}>
                    <SelectTrigger id="paid-at-issue-account" className="h-9">
                      <SelectValue placeholder={tShell('confirm_paid_account_placeholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {paidAccountOptions.map((account) => (
                        <SelectItem key={account.account_number} value={account.account_number}>
                          {account.account_number} {account.account_name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {paidEmailAvailable && (
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="paid-at-issue-email"
                      checked={paidEmailReceipt}
                      onCheckedChange={(checked) => setPaidEmailReceipt(checked === true)}
                      className="mt-0.5"
                    />
                    <Label htmlFor="paid-at-issue-email" className="text-[13px] font-normal leading-5" data-ph-mask="">
                      {tShell('confirm_paid_email_receipt', { email: selectedCustomer?.email ?? '' })}
                    </Label>
                  </div>
                )}
              </div>
            )}
            {/* A name or address the send refuses, or a förenklad faktura
                that goes out without one (crm#2080): said before it is
                issued. */}
            {confirmIntent?.kind !== 'create' && partiesVerdict !== 'ok' && (
              <InvoicePartiesNotice
                verdict={partiesVerdict}
                customerId={selectedCustomer?.id}
                canEditCompany={isCompanyAdmin && canWrite}
              />
            )}
            {/* Swedish VAT to an EU customer whose reverse charge is blocked
                needs the explicit tick before the invoice exists (#2749). */}
            {selectedCustomer && vatWarnings.length > 0 ? (
              <div className="space-y-3">
                <VatTreatmentNotice
                  tone="muted"
                  customer={selectedCustomer}
                  lineVatRates={effectiveLineVatRates}
                  onValidated={handleCustomerVatValidated}
                />
                {needsSwedishVatAcknowledgement && (
                  <div className="flex items-start gap-2">
                    <Checkbox
                      id="swedish-vat-acknowledged"
                      checked={swedishVatAcknowledged}
                      onCheckedChange={(checked) => setSwedishVatAcknowledged(checked === true)}
                      className="mt-0.5"
                    />
                    <Label htmlFor="swedish-vat-acknowledged" className="text-[13px] font-normal leading-5">
                      {tVat('acknowledge_swedish_vat')}
                    </Label>
                  </div>
                )}
              </div>
            ) : null}
          </>
        }
        confirmLabel={confirmLabel}
        confirmDisabled={confirmDisabled}
        busy={isSubmitting || isContinuingSeries}
        failure={confirmFailure}
        onConfirm={() => {
          // As the confirm shows it now: the app can change the form during the request below.
          const data = structuredClone(confirmData)
          void (async () => {
            // The confirm said where the series continues: save it first, so
            // the document gets the number the dialog showed.
            setConfirmFailure(null)
            if (confirmContinuation) {
              setIsContinuingSeries(true)
              const continued = await continueInvoiceSeries(confirmContinuation)
              setIsContinuingSeries(false)
              if (!continued.ok) {
                setConfirmFailure(`${tShell('series_continue_failed_title')}: ${getErrorMessage(continued.error, { locale })}`)
                return
              }
            }
            if (confirmIntent?.kind === 'create') void createWithoutSending(data)
            else if (confirmIntent?.kind === 'send') void sendFromEditor(data, confirmIntent.channel)
            else if (confirmIntent?.kind === 'issue_paid') {
              void sendFromEditor(data, paidChannel, { account_number: paidAccount })
            }
          })()
        }}
      />

      {/* Create customer dialog */}
      <Dialog open={isCreateCustomerOpen} onOpenChange={setIsCreateCustomerOpen}>
        <DialogContent size="wide">
          <DialogHeader>
            <DialogTitle>{t('create_customer_dialog_title')}</DialogTitle>
          </DialogHeader>
          <CustomerForm
            onSubmit={handleCreateCustomer}
            isLoading={isCreatingCustomer}
            initialData={createCustomerPrefill ? { name: createCustomerPrefill } : undefined}
          />
        </DialogContent>
      </Dialog>

      {/* Edit the picked customer's card without leaving the invoice */}
      {selectedCustomer && (
        <EditCustomerDialog
          customerId={selectedCustomer.id}
          open={isEditCustomerOpen}
          onOpenChange={setIsEditCustomerOpen}
          onSaved={handleCustomerEdited}
        />
      )}

      {/* First-invoice logo prompt (issue #520) */}
      <FirstInvoiceLogoPrompt
        open={showLogoPrompt}
        onClose={handleLogoPromptClose}
        logoUrl={logoUrl}
        onLogoUpdate={(url) => setLogoUrl(url)}
        documentLabel={getDocLabel(watchDocumentType).toLowerCase()}
      />

    </>
  )
}
