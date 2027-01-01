'use client'

import { cashAccountsForPicker } from '@/lib/cash-accounts/picker-accounts'
import { fetchListedBalances } from '@/lib/cash-accounts/fetch-listed-balances'

import { UUID_RE } from '@/lib/invariants/uuid'
import { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore, type ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations, useLocale } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FLOATING_BULK_BAR_CLASS } from '@/components/ui/floating-bulk-bar'
import { PAGE_BOTTOM_BAR_PROPS } from '@/components/ui/fab-clearance'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogVeil, useDashShellInert, DialogFooter } from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { CreateDrawer } from '@/components/ui/create-drawer'
import { OpenOnParam } from '@/components/ui/open-on-param'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { TH_CLASS, QUIET_LINK_CLASS, SHOW_MORE_STEP, ShowMoreFooter, SortableTh } from '@/components/ui/dry-table'
import { AdjustmentsHorizontalIcon, CheckIcon, CreditCardIcon, SpinnerIcon } from '@/components/icons'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState } from '@/lib/ui-state/client'
import { TX_COLUMNS, resolveTxColumns, type TxColumnId } from '@/lib/transactions/columns-v2'
import { useUrlSort } from '@/lib/hooks/use-url-sort'
import {
  TX_SORT_COLUMNS,
  TX_SORT_DEFAULT_COLUMN,
  TX_SORT_DEFAULT_DIRECTION,
  compareTxRows,
  isInsideTxWindow,
  txSortOrder,
  type TxSort,
  type TxWindowEdge,
} from '@/lib/lists/list-sort'
import {
  SKATTEKONTO_ACCOUNT_DEFAULT,
  isSkattekontoLedgerAccount,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import { isOpenSkattekontoRow, skattekontoRowsInBooks } from '@/lib/skatteverket/skattekonto-open-rows'
import { bookSkattekontoRows, splitSkattekontoBulk } from '@/lib/skatteverket/skattekonto-bulk-book'
import { CategoryPopover } from '@/components/transactions/CategoryPopover'
import { cashAccountFetchBank, cashAccountKontoLabel, cashAccountLogoUrl, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { BankFetchSyncDialog, FileSyncDialog } from '@/components/banking/BankFetchSync'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { balanceLines as sourceBalanceLines, listedOrCachedSnapshot, skattekontoShownBalance } from '@/lib/cash-accounts/listed-balance'
import { onBankSyncUpdated } from '@/lib/transactions/bank-sync-signal'
import { oldestBalanceRead } from '@/lib/cash-accounts/balance-read-at'
import { shortDateTime } from '@/lib/inkorg/dates'
import type { RowProposal } from '@/components/transactions/TransactionInboxCard'
import { underlagForReview, type CarriedUnderlag, type ReviewUnderlag } from '@/components/transactions/review-underlag'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import TransactionStatusBar from '@/components/transactions/TransactionStatusBar'
import BankSyncStatusChip from '@/components/transactions/BankSyncStatusChip'
import { ContextPicker, type ContextPickerItem } from '@/components/common/ContextPicker'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { bookedDuplicateOf } from '@/lib/transactions/booked-duplicate-answer'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { AttnLine } from '@/components/ui/attn-line'
import { useBankLedgerSuggestionNotice } from '@/components/transactions/BankLedgerSuggestionNotice'
import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'
import TransactionInboxCard from '@/components/transactions/TransactionInboxCard'
import { COLUMN_CHOOSER_CLASS, COLUMN_SHOWN_CLASS } from '@/components/transactions/list-widths'
import TransactionHistoryList from '@/components/transactions/TransactionHistoryList'
import InboxZeroState from '@/components/transactions/InboxZeroState'
import SkattekontoInboxCard from '@/components/transactions/SkattekontoInboxCard'
import SkattekontoBulkBookDialog from '@/components/skattekonto/SkattekontoBulkBookDialog'
import { useSkattekontoLedgerProposalCount } from '@/components/skattekonto/use-ledger-proposal-count'
import { useSkattekontoBulkOutcome } from '@/components/skattekonto/use-skattekonto-bulk-outcome'
import {
  SkattekontoPaymentAttnLine,
  SkattekontoPaymentDialogs,
  useSkattekontoPaymentDialogs,
  useSkattekontoPaymentDue,
} from '@/components/skattekonto/SkattekontoPayment'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { voucherWarningsOfRefusal } from '@/lib/bookkeeping/voucher-warnings-refusal'
import { mapWithConcurrency } from '@/lib/concurrency'
import {
  foldDeferredRetries,
  foldFiledVatRetries,
  runDeferredDuplicateRetries,
  tallyBatchOutcomes,
  type BatchCategorizeOutcome,
  type DeferredDuplicateBooking,
} from '@/lib/transactions/batch-duplicates'
import type { BatchDuplicateRow } from '@/components/transactions/BatchDuplicateDialog'
import type { ConfirmChoice, ConfirmOpts, MatchAlreadyBooked } from '@/components/transactions/InvoiceMatchDialog'
import { invoiceMatchBody } from '@/components/transactions/invoice-match-body'
import { readOtherPayment, type OtherPayment } from '@/components/transactions/other-payment'

import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import type { BookingTemplate } from '@/lib/bookkeeping/booking-templates'
import { categorizeBodyFor, proposalFromTemplate, proposalHue, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { supplierInvoiceReference } from '@/lib/bookkeeping/supplier-invoice-description'
import { useProposalWhy } from '@/components/transactions/proposal-why'
import type { ProposalLine } from '@/lib/bookkeeping/proposal-lines'
import type {
  TransactionWithInvoice,
  ViewMode,
  HistoryFilter,
  SourceFilter,
  CategorizeHandler,
  PotentialRotRutPayoutRequest,
} from '@/components/transactions/transaction-types'
import type { BatchAllocationPrefill } from '@/lib/transactions/parts-read'
import { readAccountSupplier, readGiroCounterparty, type GiroCounterparty, type GiroRegister } from '@/lib/transactions/giro-counterparty'
import { loadGiroRegister } from '@/lib/transactions/giro-register'
import {
  fetchExpensePayoutMatches,
  fetchPotentialMatches,
  suggestedMatchDialog,
} from '@/components/transactions/potential-matches'
import { mergeSalaryRunPayouts, salaryRunHref, type SalaryRunPayout, type SalaryRunToBook } from '@/lib/transactions/salary-run-payouts'
import { SuggestionReviewList } from '@/components/transactions/SuggestionReviewList'
import {
  isSourceFilter,
  readStoredSourceFilter,
  resolveEffectiveSourceFilter,
  writeStoredSourceFilter,
} from '@/components/transactions/source-filter-storage'
import { TRANSACTIONS_ACCOUNT_PARAM } from '@/lib/transactions/account-param'
import {
  readStoredViewMode,
  resolveInitialViewMode,
  writeStoredViewMode,
} from '@/components/transactions/view-mode-storage'
import type {
  SkattekontoBatchRowResult,
  SkattekontoTransactionWithSuggestion,
  StoredSkattekontoTransaction,
} from '@/types/skatteverket'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { findBankSkvCounterparts } from '@/lib/skatteverket/bank-counterpart'
import { skvStatusNeedsReconnect, type SkvStatusLike } from '@/lib/notices/predicates'
import { useAssistantReadsAvailable, useBookingScreenEnabled, useCompany } from '@/contexts/CompanyContext'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import { stagePickedProposal } from '@/lib/bookkeeping/booking-screen-pick'
import { forgetToBookRows } from '@/components/bookkeeping/to-book-cache'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { collectPages } from '@/lib/lists/collect-pages'
import { useRealtimeSupabase } from '@/lib/hooks/use-realtime-supabase'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import { subscribeAsUser } from '@/lib/supabase/realtime-subscribe'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { ACTIVE_COMPANY_CHANGED, noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { getCountryName } from '@/lib/vat/country-codes'
import { resolveDetachErrorMessage } from '@/components/transactions/detach-underlag'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { invoiceNumberOf } from '@/lib/bookkeeping/invoice-number'
import { roundOre } from '@/lib/money'
import type { TransactionCategory, CreateTransactionInput, Invoice, Customer, SupplierInvoice, Supplier, VatTreatment, EntityType, BookingTemplateLibrary } from '@/types'
import type { ReverseChargeKind } from '@/lib/bookkeeping/vat-entries'
import useSWR, { mutate as globalMutate } from 'swr'
import { rowProposal, type SuggestedTemplate } from '@/lib/transactions/category-suggestions'
import { readIsFresh, type AssistantRead } from '@/lib/agent/categorize/read-shape'
import { reviewRequired, type DirectBookingSettings } from '@/lib/transactions/direct-booking'
import {
  advanceSuggestionReach,
  forgetNearSuggestions,
  nextSuggestionBatch,
  suggestionReachMarker,
  SUGGESTION_FIRST_REACH,
} from '@/lib/transactions/suggestion-batches'
import { activationFor, isPersonChoice, rememberReviewChoice, reviewChoiceFor, type ReviewChoice, type ReviewChoices } from '@/lib/transactions/review-choice'

/**
 * Tell the drawer and the review to re-read a row's underlag. They read it
 * through SWR on this key, so an attach or a detach elsewhere on the page
 * has to say so or the receipt only appears on the next revalidation.
 */
function revalidateUnderlag(transactionId: string): Promise<unknown> {
  return globalMutate(`/api/transactions/${transactionId}/underlag`)
}

/** Rows warmed per pass, taken from the top of the list only: a screenful, never the backlog. */
const ASSISTANT_WARM_LIMIT = 8
const ASSISTANT_WARM_WINDOW = 30

/** Whether the tab is in front (useSyncExternalStore): background reads wait while it is not. */
function subscribeTabVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}
const tabIsVisible = () => document.visibilityState === 'visible'
const tabVisibleOnServer = () => true

/** What POST /api/transactions/suggest-categories answers for a batch of rows. */
interface SuggestCategoriesAnswer {
  template_suggestions?: Record<string, SuggestedTemplate[]>
  assistant_reads?: Record<string, AssistantRead>
  direct_booking?: DirectBookingSettings
  salary_payouts?: Record<string, SalaryRunPayout>
  salary_runs_to_book?: Record<string, SalaryRunToBook>
}
import { isImportedTransaction } from '@/lib/transactions/origin'
import { HISTORY_FILTER_PARAM, historyFilterFromParam } from '@/lib/transactions/history-filter'
import { BOOK_PER_DAY_PARAM, bulkBookable, isBookPerDayVisit, nextBookingDay } from '@/lib/transactions/book-per-day'
import { computeJeUnderlagStatus, type JeUnderlagStatus } from '@/lib/transactions/underlag-status'
import { countUnderlagForJournalEntries } from '@/lib/core/documents/underlag-counts'
import { withLivePointer } from '@/lib/transactions/is-booked'
import { isWithinBounds, resolvePeriodBounds } from '@/lib/transactions/period-filter'
import { bankRowMatchesSearch, readSearchPages, rowSearchQuery, skattekontoRowMatchesSearch } from '@/lib/lists/row-search'
import { bookedByRule } from '@/lib/rules/model'
import { bankRowInSource, countInboxScope, inboxRowsOnScreen, skattekontoInSource } from '@/lib/transactions/inbox-scope'

// Every list fetch embeds the junction so a row split over several verifikat
// (journal_entry_id NULL, #1553) renders as booked with its verifikat instead
// of "Ej bokförd" (crm#48). The nested journal_entry gives the row a label per
// link (V200, V201); see getLinkedJournalEntryIds.
// parts_count: how many parts the row's Bankgirot split has (the inbox row's
// "N delbetalningar"); the parts themselves load in the drawer.
const TRANSACTION_LIST_SELECT =
  '*, transaction_voucher_links(journal_entry_id, role, journal_entry:journal_entries(voucher_series, voucher_number)), parts_count:bank_transaction_parts(count)'
// The window's rows can be booked: is_booked tells a stale pointer from a live
// one (withLivePointer). The pending backlog never is, and it can be thousands.
const TRANSACTION_WINDOW_SELECT = `${TRANSACTION_LIST_SELECT}, is_booked`

function InlineDialogContentLoading() {
  return (
    <div className="space-y-4 py-4" role="status">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-10 w-40" />
    </div>
  )
}

const TransactionForm = dynamic(() => import('@/components/transactions/TransactionForm'), { loading: InlineDialogContentLoading })
const BatchCategorySelector = dynamic(() => import('@/components/transactions/BatchCategorySelector'), { loading: DialogLoadingSkeleton })
const InvoiceMatchDialog = dynamic(() => import('@/components/transactions/InvoiceMatchDialog'), { loading: DialogLoadingSkeleton })
const RotRutPayoutMatchDialog = dynamic(() => import('@/components/transactions/RotRutPayoutMatchDialog'), { loading: DialogLoadingSkeleton })
const ExpensePayoutMatchDialog = dynamic(() => import('@/components/transactions/ExpensePayoutMatchDialog'), { loading: DialogLoadingSkeleton })
const ExpenseClaimPickerDialog = dynamic(() => import('@/components/transactions/ExpenseClaimPickerDialog'), { loading: DialogLoadingSkeleton })
const MatchVoucherDialog = dynamic(
  () => import('@/components/transactions/MatchVoucherDialog').then((module) => module.MatchVoucherDialog),
  { loading: DialogLoadingSkeleton },
)
const InvoicePicker = dynamic(() => import('@/components/transactions/InvoicePicker'), { loading: InlineDialogContentLoading })
const MatchAllocationDialog = dynamic(() => import('@/components/transactions/MatchAllocationDialog'), { loading: DialogLoadingSkeleton })
// The match suggestion says what the bank holds for its invoices: loaded when
// it opens, with that read, as the other dialogs here are.
const SupplierInvoiceMatchSuggestionDialog = dynamic(
  () => import('@/components/transactions/SupplierInvoiceMatchSuggestionDialog'),
  { loading: DialogLoadingSkeleton },
)
const BulkBookDialog = dynamic(() => import('@/components/transactions/BulkBookDialog'), { loading: DialogLoadingSkeleton })
const TransactionBookingDialog = dynamic(() => import('@/components/transactions/TransactionBookingDialog'), { loading: DialogLoadingSkeleton })
const TransactionAttachDocumentDialog = dynamic(
  () => import('@/components/transactions/TransactionAttachDocumentDialog'),
  { loading: DialogLoadingSkeleton },
)
const QuickReviewDialog = dynamic(() => import('@/components/transactions/QuickReviewDialog'), { loading: DialogLoadingSkeleton })
const EditTransactionTitleDialog = dynamic(
  () => import('@/components/transactions/EditTransactionTitleDialog'),
  { loading: DialogLoadingSkeleton },
)
const MoveTransactionCashAccountDialog = dynamic(
  () => import('@/components/transactions/MoveTransactionCashAccountDialog'),
  { loading: DialogLoadingSkeleton },
)
const SkattekontoMatchDialog = dynamic(
  () => import('@/components/skattekonto/SkattekontoMatchDialog').then((module) => module.SkattekontoMatchDialog),
  { loading: DialogLoadingSkeleton },
)
const SkattekontoBookDialog = dynamic(
  () => import('@/components/skattekonto/SkattekontoBookDialog'),
  { loading: DialogLoadingSkeleton },
)
const SkattekontoLinkProposalsDialog = dynamic(
  () =>
    import('@/components/skattekonto/SkattekontoLinkProposalsDialog').then(
      (module) => module.SkattekontoLinkProposalsDialog,
    ),
  { loading: DialogLoadingSkeleton },
)
const DuplicateBookingDialog = dynamic(
  () => import('@/components/transactions/DuplicateBookingDialog'),
  { loading: DialogLoadingSkeleton },
)
// The confirm step of a booking-time warning (the typed verifikat's dialog):
// here for a bank row whose category booking changes the underlag for a
// momsdeklaration already filed.
const VoucherWarningsDialog = dynamic(
  () => import('@/components/bookkeeping/VoucherWarningsDialog'),
  { loading: DialogLoadingSkeleton },
)
const BatchDuplicateDialog = dynamic(
  () => import('@/components/transactions/BatchDuplicateDialog'),
  { loading: DialogLoadingSkeleton },
)
// The bank row's picker: its Konton search also finds the BAS accounts the
// company has not added yet (crm#1101).
const TemplatePicker = dynamic(
  () => import('@/components/transactions/TemplatePicker').then((m) => m.BankRowTemplatePicker),
  { loading: InlineDialogContentLoading },
)

// Journal-entry ids get interpolated into the supplier-invoice .or() filter
// string in the underlag-badge effect below. They come from journal_entries.id
// (DB-sourced), but this guard keeps the interpolated list UUID-only, matching
// /api/documents/counts.

/**
 * Every unbooked skattekonto row in the inbox can be selected: bulk Ignorera
 * applies to all of them, and bulk Bokför re-filters the selection through
 * splitSkattekontoBulk at both the button and submit time. Before #2127 only
 * rows with a deterministic suggestion got a checkbox, so a migration
 * backlog on the skattekonto (pre-first-fiscal-year rows, already-booked
 * history) could only be ignored one row at a time.
 */
function isSkvSelectable(row: SkattekontoTransactionWithSuggestion): boolean {
  return !row.journal_entry_id && !row.is_ignored
}

interface QuickReviewState {
  transaction: TransactionWithInvoice
  /** What will be booked and why: one object whoever proposed it (lib/bookkeeping/proposal.ts). */
  proposal: BookingProposal
  /** The person chose it from the picker, as opposed to the row's recommendation. */
  picked: boolean
  /** Underlag attached in the review that "Byt" closed, carried into this one. */
  underlag: ReviewUnderlag | null
}

/** account_key → its balance and booked balance from the Konton list (no status, no manual accounts). */
/** The balances Konton lists, and the books beside them: revalidated after any ledger change here. */
const LISTED_BALANCES_KEY = '/api/reconciliation/accounts?with_status=false&include_manual=false&include_unbooked=true'
const refreshListedBalances = () => void globalMutate(key => Array.isArray(key) && key[0] === LISTED_BALANCES_KEY)


export default function TransactionsPage() {
  const { company } = useCompany()
  const companyId = company?.id ?? null
  const canAskAssistant = useAssistantReadsAvailable()
  const bookingScreen = useBookingScreenEnabled()
  const router = useRouter()
  const searchParams = useSearchParams()
  const t = useTranslations('transactions')
  const errorLocale = useLocale() as ErrorLocale
  const whyFor = useProposalWhy()
  // Kategori and Konto columns plus per-user column visibility
  // (ui_state.tx_columns), UI v2 PR 4.
  const tSkvCard = useTranslations('tx_skattekonto_card')
  const { uiState } = useUiState()
  const [hiddenColumns, setHiddenColumns] = useState<string[] | null>(null)
  const txColumns = useMemo(
    () => resolveTxColumns({ hidden: hiddenColumns ?? uiState?.tx_columns?.hidden }),
    [hiddenColumns, uiState?.tx_columns?.hidden],
  )
  const setColumnsHidden = (next: string[]) => {
    setHiddenColumns(next)
    persistUiState({ tx_columns: { hidden: next } })
  }
  const toggleColumn = (id: TxColumnId) => {
    const current = hiddenColumns ?? uiState?.tx_columns?.hidden ?? []
    setColumnsHidden(current.includes(id) ? current.filter((c) => c !== id) : [...current, id])
  }
  const tDetach = useTranslations('tx_detach')
  const tCommon = useTranslations('common')
  const { canWrite, lockedTitle } = useViewerLock()
  const [transactions, setTransactions] = useState<TransactionWithInvoice[]>([])
  const [isLoading, setIsLoading] = useState(true)
  // The last list fetch failed (failed) or loaded only the window, without the
  // older pending rows (partial). Said in the page, never in a toast: with no
  // rows on screen in place of the list, with rows as one line above them.
  const [loadFailure, setLoadFailure] = useState<'failed' | 'partial' | null>(null)
  const [mode, setMode] = useState<ViewMode>('inbox')
  // The view is remembered per company (view-mode-storage.ts) and applied
  // once per company and per ?view= link, after mount: reading localStorage
  // in the initial state would differ from the server render. Only the tabs
  // write the choice; the highlight widening, the review nudge and the
  // "show ignored" toast change the view in memory only.
  const appliedViewKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!companyId) return
    const urlView = searchParams.get('view')
    const key = `${companyId}|${urlView ?? ''}`
    if (appliedViewKeyRef.current === key) return
    appliedViewKeyRef.current = key
    setMode(
      resolveInitialViewMode({
        urlView,
        hasHighlight: Boolean(searchParams.get('highlight')),
        stored: readStoredViewMode(companyId),
      }),
    )
  }, [companyId, searchParams])
  const handleModeChange = useCallback(
    (next: ViewMode) => {
      setMode(next)
      if (companyId) writeStoredViewMode(companyId, next)
    },
    [companyId],
  )
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all')
  // A link to Alla on one chip (?view=history&filter=ignored: Att bokföra's
  // "Visa ignorerade" after rows were marked) opens on that chip.
  const urlHistoryFilter = searchParams.get('view') === 'history' ? historyFilterFromParam(searchParams.get(HISTORY_FILTER_PARAM)) : null
  useEffect(() => {
    if (urlHistoryFilter) setHistoryFilter(urlHistoryFilter)
  }, [urlHistoryFilter])
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [templateSuggestions, setTemplateSuggestions] = useState<Record<string, SuggestedTemplate[]>>({})
  // The rows a booked salary run already pays out, with the run's verifikat,
  // read with the proposals (crm#1685): the row is matched to it, never booked.
  const [salaryPayouts, setSalaryPayouts] = useState<Record<string, SalaryRunPayout>>({})
  const salaryPayoutFor = (tx: TransactionWithInvoice): SalaryRunPayout | undefined =>
    tx.journal_entry_id ? undefined : salaryPayouts[tx.id]
  // The rows that pay a salary run nobody has booked yet: the run is booked
  // first, then the row is matched to its verifikat. Not a row a verifikat is
  // suggested for: that may be the salary, booked by hand.
  const [salaryRunsToBook, setSalaryRunsToBook] = useState<Record<string, SalaryRunToBook>>({})
  const salaryRunToBookFor = (tx: TransactionWithInvoice): SalaryRunToBook | undefined =>
    tx.journal_entry_id || tx.potential_voucher ? undefined : salaryRunsToBook[tx.id]
  const openSalaryRun = (run: SalaryRunToBook) => router.push(salaryRunHref(run))
  // The company's one-click switch, read with the proposals. Until it has
  // arrived no row books without its review.
  const [directBooking, setDirectBooking] = useState<DirectBookingSettings | null>(null)
  // The assistant's reads for the loaded rows, so the review opens with one
  // instead of fetching it. A ref, not state: only the review reads them, and
  // it reads at open time, so a landing read has nothing to re-render.
  const assistantReadsRef = useRef<Record<string, AssistantRead>>({})
  // Rows already sent to the assistant this session (per company), so a
  // landing read never re-triggers the sweep below.
  const warmedReadsRef = useRef<{ companyId: string | null; ids: Set<string> }>({ companyId: null, ids: new Set() })
  // The proposals above are asked for a batch at a time (the batch effect
  // further down): the rows already answered, so each is asked for once; how
  // far down the shown list the asking reaches; the scope whose asking
  // stopped on a failed batch; and the batch in flight. All of it belongs to
  // one company: the company switch drops it with the answers.
  const [suggestionsAsked, setSuggestionsAsked] = useState<ReadonlySet<string>>(() => new Set())
  const [suggestionReach, setSuggestionReach] = useState(SUGGESTION_FIRST_REACH)
  const [suggestionsStoppedIn, setSuggestionsStoppedIn] = useState<string | null>(null)
  const suggestionRunRef = useRef<{ scope: string; controller: AbortController } | null>(null)
  const suggestionForgetsRef = useRef(0)
  const [processingId, setProcessingId] = useState<string | null>(null)
  const [searchTerm, setSearchTerm] = useState('')

  // Batch selection: hover checkboxes + bulkbar (concept), no mode toggle.
  // The selections themselves are bankSelection and skvSelection below.
  const [showBatchSelector, setShowBatchSelector] = useState(false)
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  // Row expansion (concept foldout): one open row at a time, mirroring the
  // verifikat list.
  const [expandedTxId, setExpandedTxId] = useState<string | null>(null)

  // Invoice match dialog
  const [matchDialogOpen, setMatchDialogOpen] = useState(false)
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionWithInvoice | null>(null)
  const [isConfirmingMatch, setIsConfirmingMatch] = useState(false)
  const [isDismissingSuggestion, setIsDismissingSuggestion] = useState(false)
  // The match refused a booked row (MATCH_SI_TX_ALREADY_BOOKED,
  // MATCH_INVOICE_TX_ALREADY_BOOKED): the dialog's soft block, for the row it
  // was refused for.
  const [matchAlreadyBooked, setMatchAlreadyBooked] = useState<(MatchAlreadyBooked & { transactionId: string }) | null>(null)
  const [matchOtherPayment, setMatchOtherPayment] = useState<
    (OtherPayment & { transactionId: string; supplierInvoiceId: string; choice: ConfirmChoice }) | null
  >(null)
  // ROT/RUT payout confirm (Skatteverkets utbetalning for an open begäran):
  // its own dialog, same selectedTransaction / isConfirmingMatch plumbing.
  const [rotRutMatchDialogOpen, setRotRutMatchDialogOpen] = useState(false)
  // Utlägg repayment confirm (a transfer covering one person's registered
  // claims): own dialog, same selectedTransaction / isConfirmingMatch plumbing.
  const [expensePayoutDialogOpen, setExpensePayoutDialogOpen] = useState(false)
  // Manual "Matcha mot utlägg" for an outflow the exact-amount pairing missed.
  // Offered only while the company has open claims (set by the list fetch).
  const [matchExpenseTx, setMatchExpenseTx] = useState<TransactionWithInvoice | null>(null)
  const [hasOpenExpenseClaims, setHasOpenExpenseClaims] = useState(false)

  // Booking dialog (journal entry form)
  const [bookingDialogOpen, setBookingDialogOpen] = useState(false)
  const [bookingDialogTransaction, setBookingDialogTransaction] = useState<TransactionWithInvoice | null>(null)
  const [bookingDialogTemplate, setBookingDialogTemplate] = useState<BookingTemplateLibrary | null>(null)
  // "Andra rader" hand-off: the computed proposal lines from QuickReviewDialog,
  // prefilled into TransactionBookingDialog for per-line editing.
  const [bookingDialogProposalLines, setBookingDialogProposalLines] = useState<ProposalLine[] | null>(null)
  // The payout record handed over with a proposal's lines; read only beside them.
  const [bookingDialogClearingRef, setBookingDialogClearingRef] = useState<{ proposer: string; ref: string } | null>(null)
  // Radtext for the business lines when the review hands its proposal over.
  const [bookingDialogLineDescription, setBookingDialogLineDescription] = useState<string | null>(null)
  // Account picked from the template picker's "Konton" search results:
  // prefills the counter line when the manual booking dialog opens.
  const [bookingDialogAccount, setBookingDialogAccount] = useState<string | null>(null)

  // Attach-underlag dialog (tx→doc mirror of the Documents view's matcher)
  const [attachDocTx, setAttachDocTx] = useState<TransactionWithInvoice | null>(null)
  // Underlag status per booked journal_entry_id: drives the per-row
  // "Underlag"/"Underlag saknas" badges in history view.
  const [jeUnderlagStatus, setJeUnderlagStatus] = useState<Record<string, JeUnderlagStatus>>({})
  // The verifikat among them a rule booked on its own (lib/rules/autopilot.ts), read with the status.
  const [ruleBookedIds, setRuleBookedIds] = useState<ReadonlySet<string>>(new Set())
  // JE ids already requested (in-flight or done) so the enrichment effect
  // never refetches on unrelated transactions-state changes.
  const requestedJeIdsRef = useRef<{ companyId: string | null; ids: Set<string> }>({
    companyId: null,
    ids: new Set(),
  })

  // Template picker dialog
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false)
  const [templatePickerTransaction, setTemplatePickerTransaction] = useState<TransactionWithInvoice | null>(null)
  // The element the picker opens beside (chip or Bokför button); null = the dialog.
  const [templatePickerAnchor, setTemplatePickerAnchor] = useState<HTMLElement | null>(null)
  // The underlag "Byt" took from the review it closed, for the review this
  // picker opens on the same row (review-underlag.ts underlagForReview).
  const [templatePickerUnderlag, setTemplatePickerUnderlag] = useState<CarriedUnderlag | null>(null)
  // The picker renders non-modal (agent sheet stays usable); hand-restore
  // page modality while it is open. See useDashShellInert in ui/dialog.tsx.
  useDashShellInert(templatePickerOpen)

  // Invoice picker dialog (manual match)
  const [invoicePickerOpen, setInvoicePickerOpen] = useState(false)
  const [invoicePickerTransaction, setInvoicePickerTransaction] = useState<TransactionWithInvoice | null>(null)
  const [supplierInvoicePickerOpen, setSupplierInvoicePickerOpen] = useState(false)
  const [supplierInvoicePickerTransaction, setSupplierInvoicePickerTransaction] = useState<TransactionWithInvoice | null>(null)
  const [splitMatchOpen, setSplitMatchOpen] = useState(false)
  const [splitMatchTransaction, setSplitMatchTransaction] = useState<TransactionWithInvoice | null>(null)
  // The allocations the row's Bankgirot split suggests, when the drawer's
  // "Matcha N fakturor" opened the dialog; null from the plain split item.
  const [splitMatchPrefill, setSplitMatchPrefill] = useState<BatchAllocationPrefill[] | null>(null)
  // "Matcha mot befintlig verifikation": link a bank tx to an already-booked
  // voucher (salary, Fortnox import, manual entry) with no new bokföring.
  const [matchVoucherTx, setMatchVoucherTx] = useState<TransactionWithInvoice | null>(null)
  const [bulkBookOpen, setBulkBookOpen] = useState(false)

  // Quick review dialog (suggestion review before booking)
  const [quickReviewOpen, setQuickReviewOpen] = useState(false)
  const [quickReview, setQuickReview] = useState<QuickReviewState | null>(null)
  // The bookings people set in the review, by row: an account or moms they
  // changed, a template they picked. Closing the review used to forget it
  // and the row came back with the machine's proposal (PostHog 170). Kept
  // for the visit only (lib/transactions/review-choice.ts): nothing is stored.
  const [reviewChoices, setReviewChoices] = useState<ReviewChoices>({})
  const handleReviewProposalChange = useCallback((transactionId: string, held: ReviewChoice) => {
    setReviewChoices((prev) => rememberReviewChoice(prev, transactionId, held))
  }, [])

  // Prong B: prompt to match against an open supplier invoice instead of
  // categorizing direct to 2440. Triggered by a 409 TX_CATEGORIZE_SUGGEST_SI_MATCH.
  const [siMatchSuggestion, setSiMatchSuggestion] = useState<{
    transactionId: string
    // Resolved value unused: callers only await completion. runCategorize
    // resolves its outcome object, the counterparty path a journal-entry id.
    retry: () => Promise<unknown>
    candidates: Array<{
      supplier_invoice_id: string
      invoice_number: string | null
      invoice_date: string
      remaining_amount: number
      currency: string
      supplier_name: string | null
    }>
  } | null>(null)

  // Prong B (customer side): prompt to match against an unpaid customer
  // invoice instead of categorizing direct to 1510 on an inbound bank tx.
  // Triggered by a 409 TX_CATEGORIZE_SUGGEST_CI_MATCH.
  const [ciMatchSuggestion, setCiMatchSuggestion] = useState<{
    transactionId: string
    // Resolved value unused: callers only await completion. runCategorize
    // resolves its outcome object, the counterparty path a journal-entry id.
    retry: () => Promise<unknown>
    candidates: Array<{
      invoice_id: string
      invoice_number: string | null
      invoice_date: string
      remaining_amount: number
      currency: string
      customer_name: string | null
      match_reason: 'ocr_exact' | 'name_amount_fuzzy'
    }>
  } | null>(null)
  const [ciMatchProcessing, setCiMatchProcessing] = useState(false)

  // Booking-time duplicate guard (TRANSACTION_BOOK_POSSIBLE_DUPLICATE): the
  // server found this affärshändelse already booked: either another booked
  // transaction sharing this one's date+amount+bank account, OR an unlinked
  // voucher that already books the amount on the bank account (a paid invoice,
  // a salary payout). Surface the existing verifikat and let the user book
  // anyway: genuinely repeated same-day payments (e.g. identical Swish
  // transfers) are legitimate. "Bokför ändå" retries with force bound to the
  // reviewed candidate via expected_duplicate_journal_entry_id (present on both
  // candidate kinds), which the server re-detects so a stale id can't wave it.
  const [duplicateWarning, setDuplicateWarning] = useState<{
    transactionId: string
    // Resolved value unused: callers only await completion. runCategorize
    // resolves its outcome object, the counterparty path a journal-entry id.
    retry: () => Promise<unknown>
    candidate: BookedDuplicateCandidate
    // The utlägg, or the ROT/RUT begäran, when the booking is their payout: the dialog links them.
    claims?: { kind: 'expense'; ids: string[]; personKey: string } | { kind: 'rot_rut'; ids: string[] }
  } | null>(null)
  const [duplicateProcessing, setDuplicateProcessing] = useState(false)
  // TX_CATEGORIZE_VAT_PERIOD_FILED: the row is dated in a filed momsperiod and
  // its booking changes the underlag for that declaration. The person reads
  // the warning and books anyway (the resend carries confirm_filed_vat_period)
  // or leaves the row. A row of a selection is not asked here: the batch names
  // the reason once for the rows it holds back. The same slot asks
  // VOUCHER_NEEDS_CONFIRMATION, a row dated after today or too much moms on a
  // personbil (the resend carries acknowledged_warnings), which a selection is
  // never asked. The booking that asked waits for the answer
  // (askBookingQuestion), so its caller gets the verifikat the resend booked:
  // the review links its underlag to it.
  const [filedVatConfirm, setFiledVatConfirm] = useState<{ warnings: VoucherWarning[] } | null>(null)
  const filedVatAnswerRef = useRef<((confirmed: boolean) => void) | null>(null)
  // The same question for a selection, asked once after the pool settles
  // (as the duplicate guard does, #2488): each held row parks its retry.
  // How many rows of the selection booked without the duplicate check (it could not be read).
  const batchUncheckedRef = useRef(0)
  const batchFiledVatRef = useRef<Array<{ transactionId: string; warning: VoucherWarning; retry: () => Promise<BatchCategorizeOutcome> }>>([])
  const batchFiledVatAnswerRef = useRef<((confirmed: boolean) => void) | null>(null)
  const [batchFiledVatAsk, setBatchFiledVatAsk] = useState<{ warnings: VoucherWarning[]; count: number } | null>(null)

  // The same guard, asked once for a whole batch (#2488). The slot above holds
  // ONE answer, so N rows booking in parallel wrote it N times: only the last
  // writer's dialog rendered and every other flagged row landed in the batch's
  // "misslyckades" count with nothing said about why. A batch row therefore
  // parks its candidate and its force-bound retry in this ref instead of
  // opening a dialog, and handleBatchCategorize asks once when the pool has
  // settled. A ref, not state: the collector is written from inside the
  // concurrent pool and read straight after it, and a re-render per flagged
  // row would only reshuffle the list under the running batch.
  const batchDuplicatesRef = useRef<DeferredDuplicateBooking[]>([])
  const [batchDuplicateRows, setBatchDuplicateRows] = useState<BatchDuplicateRow[] | null>(null)
  // Resolves when the user answers the batch dialog, so the batch tail can
  // await the answer and narrate the whole thing in one toast.
  const batchDuplicateAnswerRef = useRef<((confirmed: boolean) => void) | null>(null)

  // Dashboard layout already resolved the effective entity type from settings.
  const entityType = company?.entity_type ?? 'enskild_firma'

  // Pagination
  const [hasMore, setHasMore] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  // The last "Ladda fler" page could not be read: said by the button, which
  // turns into the retry, instead of a spinner that just stops.
  const [loadMoreFailed, setLoadMoreFailed] = useState(false)

  // The history view pages through ALL transactions in the list's sort
  // (newest first unless a Datum or Belopp head says otherwise), while the
  // inbox needs every pending row regardless of age. Both live in the single
  // `transactions` array (so row mutations stay one code path), which means
  // the array holds a contiguous sorted window PLUS older pending rows merged
  // in. These two track the contiguous window: `pagedCountRef` is the offset
  // for the next history page (state length would overcount the merged
  // extras), and `windowEdge` is the window's last row so the history view
  // can hide the sparse pending rows beyond it (null = everything fetched).
  const pagedCountRef = useRef(0)
  const [windowEdge, setWindowEdge] = useState<TxWindowEdge | null>(null)
  // The sort the loaded window was paged in: "Visa fler" pressed before a
  // sort change's refetch lands must not page the new order at the old
  // window's offset.
  const windowSortRef = useRef<TxSort | null>(null)
  // The Datum and Belopp heads (both views), kept in ?sort=&dir=.
  const { column: sortColumn, direction: sortDirection, toggle: toggleSort } = useUrlSort(
    TX_SORT_COLUMNS,
    TX_SORT_DEFAULT_COLUMN,
    undefined,
    TX_SORT_DEFAULT_DIRECTION,
  )
  const txSort = useMemo<TxSort>(() => ({ column: sortColumn, direction: sortDirection }), [sortColumn, sortDirection])

  // Monotonic token for list fetches: a response applies only if no newer
  // fetch (scope change, realtime refresh, load-more) started after it.
  // Without it, a slow pre-filter request resolving late would overwrite the
  // active period scope's window and paging state with stale rows.
  const fetchGenerationRef = useRef(0)

  // Set of transaction IDs that are animating out (just categorized)
  const [exitingIds, setExitingIds] = useState<Set<string>>(new Set())

  // Skattekonto rows (unmatched, status='booked'). Loaded if the
  // Skatteverket extension is enabled and connected. 503/401 → silently
  // hidden (extension disabled or user not connected).
  const [skvRows, setSkvRows] = useState<SkattekontoTransactionWithSuggestion[]>([])
  // The company's skattekonto account (1630, or 2012 for an enskild firma that
  // runs it there), as the rows' list route reports it.
  const [skvAccount, setSkvAccount] = useState<SkattekontoLedgerAccount>(SKATTEKONTO_ACCOUNT_DEFAULT)
  // The date of the ingående balans on that account, as the same route
  // reports it: a row dated before it is carried by the IB and is no work
  // here (isOpenSkattekontoRow, the reading Att göra counts with).
  const [skvOpeningDate, setSkvOpeningDate] = useState<string | null>(null)
  const [skvMatchTarget, setSkvMatchTarget] = useState<StoredSkattekontoTransaction | null>(
    null,
  )
  // Inline single-row booking dialog (replaces the old draft-then-navigate
  // flow that dumped the user in /bookkeeping and lost all list state).
  const [skvBookTarget, setSkvBookTarget] = useState<SkattekontoTransactionWithSuggestion | null>(
    null,
  )
  // SKV bulk selection (skvSelection below): deliberately a SEPARATE set
  // from the bank `selectedIds`: every bank batch handler POSTs
  // /api/transactions/* and would 404 on skattekonto ids.
  const [skvBulkConfirmOpen, setSkvBulkConfirmOpen] = useState(false)
  const [skvBulkSubmitting, setSkvBulkSubmitting] = useState(false)
  const { toastOutcome: toastSkvBulkOutcome } = useSkattekontoBulkOutcome()
  // True when an SKV connection exists but is dead (needs_reconsent, or
  // expired with no refresh left). Drives the reconnect banner: without it
  // a user whose token died sees an empty skattekonto and has no reason to
  // ever visit the settings panel where the reconnect prompt lives.
  const [skvNeedsReconnect, setSkvNeedsReconnect] = useState(false)

  // The user's WANTED source filter, persisted per company (#1105, per-company
  // since v2). What the page actually filters by is the derived
  // effectiveSourceFilter below, which falls back to 'all' while the wanted
  // source's items are still loading or when the source went stale.
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')

  // A valid ?source= deep link overrides the remembered choice for this
  // visit only: it is applied to state, never written to storage. Keyed on
  // the param's value, not the whole query: a sort click rewrites the query
  // and must not reset a source the user picked since.
  const urlSource = searchParams.get('source')
  const urlKonto = searchParams.get(TRANSACTIONS_ACCOUNT_PARAM)
  useEffect(() => {
    if (!companyId) return
    // ?konto=1930 names a bank account by its ledger account; it resolves once the
    // accounts are known (konto effect below).
    if (urlKonto) return
    setSourceFilter(isSourceFilter(urlSource) ? urlSource : readStoredSourceFilter(companyId))
  }, [companyId, urlSource, urlKonto])

  // Each account's ledger account, for the ?konto= deep link (filled once the accounts load).
  const ledgerByAccountRef = useRef(new Map<string, string>())
  const handleSourceFilterChange = useCallback(
    (next: SourceFilter) => {
      setSourceFilter(next)
      if (companyId) writeStoredSourceFilter(companyId, next)
      // The choice is in the address too, so the view can be linked and bookmarked:
      // ?konto=<ledger account> for a bank account, ?source=<source> otherwise, nothing for all.
      const params = new URLSearchParams(window.location.search)
      params.delete(TRANSACTIONS_ACCOUNT_PARAM); params.delete('source')
      const ledger = next.startsWith('acct:') ? ledgerByAccountRef.current.get(next.slice(5)) : undefined
      if (ledger) params.set(TRANSACTIONS_ACCOUNT_PARAM, ledger)
      else if (next !== 'all') params.set('source', next)
      const query = params.toString()
      window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`)
    },
    [companyId],
  )

  // Period scope (räkenskapsår): the app-wide year beside the company name
  // (Stil v3), visible on every page, so a year chosen elsewhere never hides
  // pending rows here unseen; the footer still names rows outside it. Rows
  // the scope hides leave both batch selections when it renders
  // (useBulkSelection): every batch action operates on "what you see".
  // Quarter chips existed briefly (#1545) but were dropped: on a brutet
  // räkenskapsår they were not momsdeklaration quarters.
  const fiscalScope = useFiscalScope()
  // Footer "Visa alla": this visit lists every year, without moving the
  // app-wide year. A new year chosen in the sidebar ends it.
  const [showAllYears, setShowAllYears] = useState(false)
  const [seenYear, setSeenYear] = useState<string | null | undefined>(undefined)
  if (fiscalScope.ready && seenYear !== fiscalScope.periodId) {
    setSeenYear(fiscalScope.periodId)
    if (seenYear !== undefined) setShowAllYears(false)
  }
  const fyPeriod = showAllYears ? null : fiscalScope.period
  const periodBounds = useMemo(() => resolvePeriodBounds(fyPeriod, null), [fyPeriod])
  const clearPeriodFilter = useCallback(() => setShowAllYears(true), [])
  // Registered cash accounts (cash_accounts): the account chooser's rows,
  // with PSD2 balances when the bank reports them.
  // Registered, enabled cash accounts for the account chooser: session-cached
  // and seeded by the dashboard layout (lib/reference-data), so the chooser
  // renders populated on the first paint. Bank sync invalidates the entry.
  const { cashAccounts: everyCashAccount } = useCashAccounts()
  // Enabled accounts, plus an archived one while it is the chosen source: Konton links an
  // archived account's rows here (they are never removed).
  const cashAccounts = useMemo(
    () => cashAccountsForPicker(everyCashAccount, companyId, sourceFilter),
    [everyCashAccount, companyId, sourceFilter],
  )
  useEffect(() => {
    ledgerByAccountRef.current = new Map(everyCashAccount.map((a) => [a.id, a.ledger_account]))
  }, [everyCashAccount])
  // ?konto=1930: the bank account on that ledger account (an enabled one first), this visit only.
  const kontoAccountId = useMemo(() => {
    if (!urlKonto) return null
    const matches = everyCashAccount.filter((a) => a.ledger_account === urlKonto)
    return (matches.find((a) => a.enabled) ?? matches[0])?.id ?? null
  }, [everyCashAccount, urlKonto])
  const [appliedKonto, setAppliedKonto] = useState<string | null>(null)
  if (kontoAccountId && appliedKonto !== `${urlKonto}:${kontoAccountId}`) {
    setAppliedKonto(`${urlKonto}:${kontoAccountId}`)
    setSourceFilter(`acct:${kontoAccountId}`)
  }
  // v2 column texts. Konto = the account's bank plus its last digits (or its
  // ledger account), from lib/cash-accounts/labels.ts: the connection's bank,
  // never the payee columns an invoice prints. Kategori = the match hint the
  // row already carries, or null so the cell prompts "Välj kategori".
  const accountLabelFor = (tx: TransactionWithInvoice): string | null => {
    const acct = tx.cash_account_id ? cashAccounts.find((a) => a.id === tx.cash_account_id) : undefined
    return acct ? cashAccountKontoLabel(acct) : null
  }
  // The brand mark next to the Konto text (bank, Stripe, Skatteverket).
  const accountLogoFor = (tx: TransactionWithInvoice): string | null => {
    const acct = tx.cash_account_id ? cashAccounts.find((a) => a.id === tx.cash_account_id) : undefined
    return acct ? cashAccountLogoUrl(acct) : null
  }
  // The top suggestion (counterparty template, then keyword/MCC)
  // stands in the Kategori cell so the person sees what Bokför will do
  // before clicking anything. Suggestions arrive with the list
  // (the suggestion batches), so nothing is computed on click.
  // The booking the person set in the review, while it stands, comes before
  // every proposal: the row wears it and Bokför opens the review on it.
  const rowProposalFor = (tx: TransactionWithInvoice): SuggestedTemplate | undefined =>
    reviewChoiceFor(reviewChoices, tx) ?? rowProposal(templateSuggestions[tx.id])
  // A decision the company already made (a rule, a settled counterpart, a
  // sure read of a receipt) books from the row; the company's switch and the
  // rule's own say come first (lib/transactions/direct-booking.ts). The row's
  // label and bookProposal both ask this.
  const booksFromRow = (s: SuggestedTemplate): boolean => !!directBooking && !reviewRequired(s, directBooking)
  const proposalFor = (tx: TransactionWithInvoice): RowProposal | null => {
    if (tx.journal_entry_id || tx.is_business !== null) return null
    const s = rowProposalFor(tx)
    if (!s) return null
    return { label: s.name_sv, hue: proposalHue(s), confidence: s.confidence, why: whyFor(s), own: isPersonChoice(s), direct: booksFromRow(s) }
  }
  const categoryLabelFor = (tx: TransactionWithInvoice): string | null => {
    if (tx.potential_invoice && !tx.invoice_id)
      return t('cat_hint_invoice', { number: invoiceNumberOf(tx.potential_invoice) ?? '' })
    if (tx.potential_supplier_invoice) return t('cat_hint_supplier_invoice')
    if (tx.potential_rot_rut_payout) return t('cat_hint_rot_rut')
    if (tx.potential_expense_payout) return t('cat_hint_expense')
    const salaryPayout = salaryPayoutFor(tx) ?? salaryRunToBookFor(tx)
    if (salaryPayout) return t('cat_hint_salary_run', { period: salaryPayout.period })
    if (tx.potential_voucher) return t('cat_hint_voucher')
    return null
  }

  const { toast } = useToast()
  const { dialogProps: confirmDialogProps, confirm } = useDestructiveConfirm()
  // Bank transaction whose title is being edited (null = dialog closed).
  const [editTitleTarget, setEditTitleTarget] = useState<TransactionWithInvoice | null>(null)
  // Bank transaction being moved to another cash account (null = dialog closed).
  const [moveAccountTarget, setMoveAccountTarget] = useState<TransactionWithInvoice | null>(null)
  const supabase = useRealtimeSupabase()
  // A company with no bank row in any year meets the start card, not the
  // period line: "Välj Alla räkenskapsår" names rows that do not exist. Asked
  // only when the year's list comes back empty.
  const [noRowsInAnyYear, setNoRowsInAnyYear] = useState(false)
  const yearListEmpty = !isLoading && !!periodBounds && transactions.length === 0 && skvRows.length === 0
  useEffect(() => {
    if (!companyId || !yearListEmpty) return
    let cancelled = false
    void supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .then(({ count, error }) => {
        if (!cancelled && !error) setNoRowsInAnyYear(count === 0)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, supabase, yearListEmpty])
  // Whose giro number a row that names nobody shows (crm#1204): the company's
  // own bankgiro, or the one supplier card carrying it. Read once per company;
  // nothing is shown until the register is in, so a row never flips from
  // "likely" to "yours".
  const [giroLoaded, setGiroLoaded] = useState<{ companyId: string; register: GiroRegister } | null>(null)
  useEffect(() => {
    if (!companyId) return
    let live = true
    void loadGiroRegister(supabase, companyId).then((register) => {
      if (live) setGiroLoaded({ companyId, register })
    })
    return () => {
      live = false
    }
  }, [companyId, supabase])
  const giroRegister = giroLoaded && giroLoaded.companyId === companyId ? giroLoaded.register : null
  const giroCounterpartyFor = useCallback(
    // A named row (a bank sync's recipient) still shows the supplier card its paid giro is on.
    (tx: TransactionWithInvoice): GiroCounterparty | null => (giroRegister ? readGiroCounterparty(tx, giroRegister) ?? readAccountSupplier(tx, giroRegister) : null),
    [giroRegister],
  )
  const highlightId = searchParams.get('highlight')
  // ?open=match beside ?highlight: also open the row's suggested match (Att
  // göra sends a match that needs a decision here, e.g. an overpayment).
  const openMatchOnHighlight = searchParams.get('open') === 'match'
  // Tracks the last highlight target we acted on so re-renders don't re-trigger
  // the auto-open every time the user closes the categorize panel.
  const handledHighlightRef = useRef<string | null>(null)
  const refreshTransactionsInFlightRef = useRef(false)
  const refreshTransactionsQueuedRef = useRef(false)

  // "Kör matchning igen" in the review surface.
  const [rerunningMatch, setRerunningMatch] = useState(false)

  // Open rows that carry the quiet "från perioden före din migrering" marker:
  // dated inside the imported bokföring's coverage AND explained by it (an
  // unlinked voucher set of the same amount within a week, see
  // GET /api/transactions/migration-coverage). Date alone marked rows the old
  // system never booked as "most likely already imported" (crm#1239). It
  // never suggests a sync skip date (that was #917).
  //
  // Asked again only when rows ARRIVE (first load, a sync, a company switch):
  // a booked or ignored row just leaves the inbox and needs no new answer. A
  // generation counter, not an effect cleanup, discards a stale answer, so a
  // booking mid-request (the count drops) does not cancel the in-flight one.
  const [preMigrationIds, setPreMigrationIds] = useState<ReadonlySet<string>>(() => new Set())
  const pendingRowCount = useMemo(
    () => transactions.reduce((n, t) => (t.is_business === null && !t.is_ignored ? n + 1 : n), 0),
    [transactions],
  )
  const preMigrationAskedRef = useRef<{ companyId: string | null; count: number }>({ companyId: null, count: 0 })
  const preMigrationGenerationRef = useRef(0)
  useEffect(() => {
    const asked = preMigrationAskedRef.current
    const sameCompany = asked.companyId === companyId
    preMigrationAskedRef.current = { companyId, count: pendingRowCount }
    if (!sameCompany) {
      preMigrationGenerationRef.current++
      setPreMigrationIds(new Set())
    }
    if (!companyId || pendingRowCount === 0 || (sameCompany && pendingRowCount <= asked.count)) return
    const generation = ++preMigrationGenerationRef.current
    ;(async () => {
      try {
        const response = await fetch('/api/transactions/migration-coverage')
        if (!response.ok) return
        const payload = (await response.json()) as { data?: { explained_ids?: string[] } }
        if (generation === preMigrationGenerationRef.current) {
          setPreMigrationIds(new Set(payload.data?.explained_ids ?? []))
        }
      } catch {
        // Advisory: without an answer no row carries the marker, the same as
        // a row the ledger does not explain. The booking doors keep their guard.
      }
    })()
  }, [companyId, pendingRowCount])

  // Computed lists. Exiting rows (just booked/ignored/deleted) stay IN this
  // list on purpose: they render for the 350ms exit window with the .row-exit
  // collapse animation instead of popping out the same frame, and the delayed
  // state patch (finishBooking et al.) is what actually drops them. Logic
  // surfaces that must not act on a leaving row (batch select) exclude
  // exitingIds themselves.
  const uncategorizedTransactions = useMemo(
    () => transactions
      // The exitingIds clause pins a leaving row even when a realtime-echo
      // refetch replaces its state with the booked shape mid-window: the
      // animation still finishes instead of being cut to a jump.
      .filter((t) => (t.is_business === null && !t.is_ignored) || exitingIds.has(t.id))
      .sort((a, b) => {
        const aHasMatch = a.potential_invoice || a.potential_supplier_invoice || a.potential_rot_rut_payout || a.potential_expense_payout ? 1 : 0
        const bHasMatch = b.potential_invoice || b.potential_supplier_invoice || b.potential_rot_rut_payout || b.potential_expense_payout ? 1 : 0
        if (aHasMatch !== bHasMatch) return bHasMatch - aHasMatch
        return b.date.localeCompare(a.date)
      }),
    [exitingIds, transactions],
  )

  // Journal-entry match suggestions awaiting review (the migrator surface).
  // potential_voucher is already revalidated (posted-only) at enrichment time,
  // and DB triggers clear consumed/reversed suggestions, so this list is
  // honest without extra queries.
  const suggestionItems = useMemo(
    () =>
      transactions.filter(
        (t) => t.potential_voucher && !t.journal_entry_id && !t.is_ignored && !exitingIds.has(t.id),
      ),
    [exitingIds, transactions],
  )

  // Merged inbox: bank tx + SKV rows interleaved in the list's sort (newest
  // first by default). Source filter narrows to one side. SKV rows always go
  // after bank rows on the same date: bank tx tend to have invoice-match
  // suggestions and we'd rather surface those first.
  type InboxItem =
    | { source: 'bank'; date: string; amount: number; data: TransactionWithInvoice }
    | { source: 'skatteverket'; date: string; amount: number; data: SkattekontoTransactionWithSuggestion }

  const skvUnmatched = useMemo(
    () => skvRows.filter((row) => isOpenSkattekontoRow(row, skvOpeningDate)),
    [skvRows, skvOpeningDate],
  )
  // Booking, matching or ignoring a skattekonto row here changes the nav
  // badge, which counts these rows too; skattekonto has no realtime channel,
  // so the reloaded list moves it. The first count is the page load itself.
  const skvUnmatchedCountRef = useRef<number | null>(null)
  useEffect(() => {
    const previous = skvUnmatchedCountRef.current
    skvUnmatchedCountRef.current = skvUnmatched.length
    if (previous !== null && previous !== skvUnmatched.length) refreshWorklistBadges()
  }, [skvUnmatched.length])

  const bankToSkvHints = useMemo(
    () => findBankSkvCounterparts({
      bankRows: uncategorizedTransactions.map((transaction) => ({
        id: transaction.id,
        date: transaction.date,
        amount: transaction.amount,
      })),
      skvRows: skvUnmatched,
    }),
    [skvUnmatched, uncategorizedTransactions],
  )

  // History shows only the contiguous sorted window: the pending rows merged
  // in for the inbox would otherwise render as sparse, gap-ridden months past
  // the window and read as missing bookkeeping. Rows tied with the edge may
  // slip in; they are real rows of that date (or amount), so harmless. The
  // edge carries the sort it was paged in, so right after a sort change the
  // old window still shows (re-sorted) until the new one lands.
  // Under Ignorerade every ignored row in state shows, window or not: that
  // list is sparse by nature and reads as nothing missing.
  const historyTransactions = useMemo(
    () =>
      transactions.filter(
        (t) =>
          (isInsideTxWindow(t, windowEdge) ||
            (historyFilter === 'ignored' && t.is_ignored)) &&
          // Server-side scope catches up on refetch; this keeps the view
          // correct in the transition frame after a filter change.
          isWithinBounds(t.date, periodBounds),
      ),
    [transactions, windowEdge, periodBounds, historyFilter],
  )

  // SKV rows shown in the history view, narrowed to the active period. The
  // list component filters by search/source itself but knows nothing about
  // period bounds.
  const skvRowsInScope = useMemo(
    () => skvRows.filter((r) => isWithinBounds(r.transaktionsdatum, periodBounds)),
    [skvRows, periodBounds],
  )

  // Account chooser (concept scene 10): the source picker doubles as a
  // balance readout. The total sums only SEK ledgers (mixing currencies into
  // one figure would be a lie); null hides the annotation entirely. A company
  // card's balance is a debt, not cash: "Alla konton" never nets it against
  // the bank (the card keeps its own figure in the picker).
  // The balances Konton shows: the bank's own figure, or for an account without a bank connection
  // the saldo of its newest imported row, and the skattekonto's from Skatteverket.
  const { data: listedBalances } = useSWR(companyId ? [LISTED_BALANCES_KEY, companyId] as const : null, fetchListedBalances)
  // A sync can change only the bank's balance, without new rows for realtime to see.
  useEffect(() => onBankSyncUpdated(refreshListedBalances), [])
  // Once an account's entry is here its balance is the one shown and compared with its booked
  // balance: both come from one read, while the cash-account cache can lag behind.
  const balanceSnapshotOf = useCallback(
    (account: { id: string; balance?: number | null; balance_updated_at?: string | null }) => listedOrCachedSnapshot(listedBalances?.get(`bank:${account.id}`), account),
    [listedBalances],
  )
  const balanceOf = useCallback((account: { id: string; balance?: number | null }) => balanceSnapshotOf(account).balance, [balanceSnapshotOf])
  const sekBalances = useMemo(() => cashAccounts.filter(
    (a) => a.enabled && a.currency === 'SEK' && balanceOf(a) != null && (a.kind ?? 'bank') === 'bank',
  ), [cashAccounts, balanceOf])
  const totalSourceBalance = useMemo(() => {
    if (sekBalances.length === 0) return null
    return sekBalances.reduce((sum, a) => sum + (balanceOf(a) ?? 0), 0)
  }, [sekBalances, balanceOf])
  // The same accounts in the books: compared only when every one of them has its booked balance.
  const totalBookedBalance = useMemo(() => {
    const booked = sekBalances.map((a) => listedBalances?.get(`bank:${a.id}`)?.booked ?? null)
    if (sekBalances.length === 0 || booked.some((b) => b == null)) return null
    return booked.reduce<number>((sum, b) => sum + (b ?? 0), 0)
  }, [sekBalances, listedBalances])

  // The same accounts with everything synced but not booked yet: only when every one of them has it.
  const totalSyncedBalance = useMemo(() => {
    const synced = sekBalances.map((a) => listedBalances?.get(`bank:${a.id}`)?.withUnbooked ?? null)
    if (sekBalances.length === 0 || synced.some((b) => b == null)) return null
    return synced.reduce<number>((sum, b) => sum + (b ?? 0), 0)
  }, [sekBalances, listedBalances])

  // The picker is shared by both view modes (convention 8), so 'bank:other'
  // must surface when EITHER dataset holds unassigned rows: history can hold
  // older null-account rows after every pending row got assigned.
  const hasUnassignedBankRows = useMemo(
    () =>
      uncategorizedTransactions.some((tx) => tx.cash_account_id == null) ||
      historyTransactions.some((tx) => tx.cash_account_id == null),
    [uncategorizedTransactions, historyTransactions],
  )

  const sourceItems = useMemo<ContextPickerItem[]>(() => {
    // Keep the Skatteverket source pickable while reconnect is needed even
    // though the rows fetch fails then (401 -> skvRows []): the reconnect
    // attn line only renders under this source, so dropping the option would
    // hide the reconnect path exactly when it applies.
    const showSkvSource = skvRows.length > 0 || skvNeedsReconnect
    // Each account's three balances, one per line, or one "Saldo" line when they agree
    // (definitions in the page's help).
    const balanceLines = (
      booked: number | null | undefined,
      own: { key: 'source_line_bank' | 'source_line_skatteverket'; amount: number | null | undefined },
      synced: number | null | undefined,
      currency?: string,
    ): string[] | undefined => {
      const key = { booked: 'source_line_booked', own: own.key, synced: 'source_line_synced', same: 'source_line_same' } as const
      const lines = sourceBalanceLines(booked, own.amount, synced).map((line) => t(key[line.kind], { amount: formatCurrency(line.amount, currency) }))
      return lines.length > 0 ? lines : undefined
    }
    // A sync reads new rows more often than the balance, so a balance says
    // when it was read. Always with its day: it can be from the day before.
    const readAtLine = (at: string | null) =>
      at ? t('source_balance_read_at', { when: shortDateTime(at, errorLocale) }) : undefined
    const items: ContextPickerItem[] = [
      {
        id: 'all',
        label: t('source_all_label'),
        annotation: totalSourceBalance != null ? formatCurrency(totalSourceBalance) : undefined,
        booked: compareBooked(totalSourceBalance, totalBookedBalance, (n) => formatCurrency(n)),
        lines: balanceLines(totalBookedBalance, { key: 'source_line_bank', amount: totalSourceBalance }, totalSyncedBalance),
        annotationDetail: totalSourceBalance != null ? readAtLine(oldestBalanceRead(sekBalances.map(account => ({ balance_updated_at: balanceSnapshotOf(account).balanceAt })))) : undefined,
      },
    ]
    for (const account of cashAccounts) {
      items.push({
        id: `acct:${account.id}`,
        label: `${account.name || t('source_account_fallback')} ${account.ledger_account}${account.enabled ? '' : ` · ${t('source_archived')}`}`,
        // An archived account's last bank balance is history, not a balance: none shown.
        annotation: account.enabled && balanceOf(account) != null ? formatCurrency(balanceOf(account) ?? 0, account.currency) : undefined,
        booked: account.enabled ? compareBooked(balanceOf(account), listedBalances?.get(`bank:${account.id}`)?.booked, (n) => formatCurrency(n, account.currency)) : undefined,
        lines: account.enabled
          ? balanceLines(
            listedBalances?.get(`bank:${account.id}`)?.booked,
            { key: 'source_line_bank', amount: balanceOf(account) },
            listedBalances?.get(`bank:${account.id}`)?.withUnbooked,
            account.currency,
          )
          : undefined,
        annotationDetail: account.enabled ? readAtLine(balanceSnapshotOf(account).balanceAt) : undefined,
      })
    }
    if (cashAccounts.length === 0 && showSkvSource) {
      // No registered cash accounts yet: keep the plain bank/skattekonto split.
      items.push({ id: 'bank', label: t('source_bank_label') })
    } else if (cashAccounts.length > 0 && hasUnassignedBankRows) {
      items.push({ id: 'bank:other', label: t('source_bank_other') })
    }
    if (showSkvSource) {
      const skv = listedBalances?.get('skattekonto')
      // Skatteverket's balance lags a payment already made from the bank: the chip shows the
      // synced balance (unbooked transactions included), so a paid debt reads as paid.
      const { shown } = skattekontoShownBalance(skv)
      items.push({
        id: 'skatteverket',
        // Named with its ledger account like the bank accounts above (Skattekonto 1630).
        label: `${t('source_skatteverket_label')} ${skvAccount}`,
        annotation: shown != null ? formatCurrency(shown) : undefined,
        lines: balanceLines(skv?.booked, { key: 'source_line_skatteverket', amount: skv?.balance }, skv?.withUnbooked),
        booked: compareBooked(shown, skv?.booked, (n) => formatCurrency(n)),
      })
    }
    return items
  }, [cashAccounts, errorLocale, sekBalances, hasUnassignedBankRows, skvAccount, skvNeedsReconnect, skvRows.length, t, totalSourceBalance, totalBookedBalance, totalSyncedBalance, balanceOf, balanceSnapshotOf, listedBalances])

  // Filtered to Skatteverket, the list asks for the same payment as the
  // Skattekonto page (components/skattekonto/SkattekontoPayment.tsx).
  const skvPayment = useSkattekontoPaymentDue(sourceFilter === 'skatteverket')
  const reloadSkvPayment = skvPayment.reload
  const skvPaymentDialogs = useSkattekontoPaymentDialogs({ enabled: sourceFilter === 'skatteverket' })

  // What the page actually filters by. A narrowed filter whose source is not
  // (yet) among the items, because cash accounts / skv rows / transactions
  // are still loading, or because the source went stale (account disabled,
  // skv rows drained, "övriga" bucket emptied), resolves to 'all' instead of
  // filtering the inbox down to an invisible source. Deriving this (rather
  // than resetting state, as the old guard effect did) removes the mount-time
  // race that wiped the persisted choice before the async sources arrived.
  const effectiveSourceFilter = useMemo(
    () =>
      resolveEffectiveSourceFilter(
        sourceFilter,
        sourceItems.map((item) => item.id),
      ),
    [sourceFilter, sourceItems],
  )

  // Synka (BankID) for the chosen account, or for every Avanza/Northmill account when all sources show.
  const fetchAccounts = useMemo<FetchAccountRef[]>(() => {
    const accounts = effectiveSourceFilter === 'all'
      ? cashAccounts.filter((a) => a.enabled)
      : cashAccounts.filter((a) => `acct:${a.id}` === effectiveSourceFilter)
    return accounts.flatMap((a) => {
      const bank = cashAccountFetchBank(a)
      return bank ? [{ id: a.id, bank, name: a.name || `${t('source_account_fallback')} ${a.ledger_account}` }] : []
    })
  }, [cashAccounts, effectiveSourceFilter, t])
  const [syncingAccount, setSyncingAccount] = useState<FetchAccountRef | null>(null)
  // Bank accounts in view without any connection: Synka reads the bank's statement file.
  const fileAccounts = useMemo(() => {
    const accounts = effectiveSourceFilter === 'all'
      ? cashAccounts.filter((a) => a.enabled)
      : cashAccounts.filter((a) => `acct:${a.id}` === effectiveSourceFilter && a.enabled)
    return accounts
      .filter((a) => (a.kind ?? 'bank') === 'bank' && !a.bank_connection_id && !cashAccountFetchBank(a))
      .map((a) => ({ id: a.id, name: `${a.name || t('source_account_fallback')} ${a.ledger_account}` }))
  }, [cashAccounts, effectiveSourceFilter, t])
  const [fileSyncAccount, setFileSyncAccount] = useState<{ id: string; name: string } | null>(null)
  // The bank connection is what Synka runs when every source shows or a connected account is chosen.
  const connectedInView = effectiveSourceFilter === 'all'
    || cashAccounts.some((a) => `acct:${a.id}` === effectiveSourceFilter && Boolean(a.bank_connection_id))

  // The company card the source picker narrows to, if it is one.
  const emptyCardSource = useMemo(
    () => cashAccounts.find((a) => a.kind === 'card' && `acct:${a.id}` === effectiveSourceFilter) ?? null,
    [cashAccounts, effectiveSourceFilter],
  )

  // Skattekonto rows a verifikat already holds (imported history, PH 171):
  // one line with the one action that links them all, instead of a cover
  // answer per row. Read only while open skattekonto rows are in view; the
  // count reloads as the open rows change.
  const [skvLinkAllOpen, setSkvLinkAllOpen] = useState(false)
  const { count: skvLedgerProposals, refresh: refreshSkvLedgerProposals } =
    useSkattekontoLedgerProposalCount(
      skvUnmatched.length > 0 && skattekontoInSource(effectiveSourceFilter),
      skvUnmatched.length,
    )

  // Every pending row (bank + skattekonto) in exactly one bucket: shown by
  // the active source and period (the tab badge), hidden by the source, or
  // outside the period. The badge reads the same source predicate as the
  // list below (lib/transactions/inbox-scope), so it counts what the list
  // shows: before, it counted bank rows only, from a separate DB head count
  // that ignored the source picker (crm#1056, crm#1043). BFL 5 kap: pending
  // affarshandelser must never disappear silently, so the footer names each
  // hidden count with a one-click way back.
  const inboxScope = useMemo(
    () =>
      countInboxScope({
        bankRows: uncategorizedTransactions,
        skattekontoRows: skvUnmatched,
        source: effectiveSourceFilter,
        period: periodBounds,
        leaving: exitingIds,
      }),
    [effectiveSourceFilter, exitingIds, periodBounds, skvUnmatched, uncategorizedTransactions],
  )

  // Declared after sourceItems/effectiveSourceFilter because the inbox must
  // filter by the EFFECTIVE source, never the raw wanted one.
  const inboxItems = useMemo<InboxItem[]>(() => {
    const items: InboxItem[] = []
    const query = rowSearchQuery(searchTerm)
    if (effectiveSourceFilter !== 'skatteverket') {
      for (const tx of uncategorizedTransactions) {
        // The refetch already narrows state server-side; this check makes the
        // filter correct immediately on change, before the refetch lands.
        if (!isWithinBounds(tx.date, periodBounds)) continue
        if (!bankRowInSource(tx.cash_account_id, effectiveSourceFilter)) continue
        if (!bankRowMatchesSearch(tx, query)) continue
        items.push({ source: 'bank', date: tx.date, amount: tx.amount, data: tx })
      }
    }
    if (skattekontoInSource(effectiveSourceFilter)) {
      // Inbox only shows SKV rows that need action: no verifikat yet, and
      // not carried by the IB on the skattekonto account.
      for (const r of skvRows) {
        // Exiting rows stay rendered for the exit animation, even if a
        // refetch already gave them a journal_entry_id (or an ignore) mid-
        // window (see above).
        if (!isOpenSkattekontoRow(r, skvOpeningDate) && !exitingIds.has(r.id)) continue
        // SKV rows live client-side only, so the period filter applies here.
        if (!isWithinBounds(r.transaktionsdatum, periodBounds)) continue
        if (!skattekontoRowMatchesSearch(r, query)) continue
        items.push({ source: 'skatteverket', date: r.transaktionsdatum, amount: r.belopp_skatteverket, data: r })
      }
    }
    return items.sort((a, b) => {
      const bySort = compareTxRows(a, b, txSort)
      if (bySort !== 0) return bySort
      // Same date → bank first so invoice-match cards lead.
      if (a.source !== b.source) return a.source === 'bank' ? -1 : 1
      return 0
    })
  }, [effectiveSourceFilter, exitingIds, periodBounds, searchTerm, skvOpeningDate, skvRows, txSort, uncategorizedTransactions])

  // The list mounts its first SHOW_MORE_STEP rows and more on request, as the
  // invoice lists do. It mounted every pending row, each a full card with its
  // menus and suggestions, and a backlog of thousands of unbooked rows froze
  // the tab. The view above stays whole: the counts, the badge and select-all
  // still cover every pending row (BFL 5 kap: none may silently drop out).
  const [inboxShown, setInboxShown] = useState(SHOW_MORE_STEP)
  const inboxOnScreen = useMemo(
    () => inboxRowsOnScreen(inboxItems, inboxShown, highlightId),
    [highlightId, inboxItems, inboxShown],
  )

  // Rows the bulkbar's "Markera alla" can select: the visible bank rows
  // (they feed the /api/transactions/* batch handlers) ...
  const selectableInboxIds = useMemo(
    () =>
      inboxItems
        // Rows mid-exit still render (for the animation) but must not be
        // selectable: they are already booked/deleted server-side.
        .filter((item) => item.source === 'bank' && !exitingIds.has(item.data.id))
        .map((item) => item.data.id),
    [exitingIds, inboxItems],
  )

  // ... plus the visible unbooked skattekonto rows. Ignorera applies to all
  // of them; Bokför only to the deterministic subset (rule matched, no
  // duplicate hint, genomförd), which goes through the skatteverket
  // extension's bokfor-batch endpoint instead.
  const selectableSkvIds = useMemo(
    () =>
      inboxItems
        .filter(
          (item) =>
            item.source === 'skatteverket' &&
            isSkvSelectable(item.data) &&
            !exitingIds.has(item.data.id),
        )
        .map((item) => item.data.id),
    [exitingIds, inboxItems],
  )

  // Shift-click ranges run per selection set: bank rows and skattekonto rows
  // are interleaved in one table but are booked through different endpoints,
  // so each range walks only its own selectable ids in rendered order.
  // Each selection holds only its own selectable rows of the current view:
  // a search, source, period or exit animation that hides a ticked row drops
  // it, so the bar never counts or acts on a row the user cannot see.
  // Ranges walk the rows on screen in rendered order; select-all takes the
  // whole view (useBulkSelection's rangeIds, as on the invoice lists).
  const bankSelection = useBulkSelection(selectableInboxIds, {
    rangeIds: inboxOnScreen.flatMap((item) =>
      item.source === 'bank' && !exitingIds.has(item.data.id) ? [item.data.id] : [],
    ),
  })
  const skvSelection = useBulkSelection(selectableSkvIds, {
    rangeIds: inboxOnScreen.flatMap((item) =>
      item.source === 'skatteverket' && isSkvSelectable(item.data) && !exitingIds.has(item.data.id)
        ? [item.data.id]
        : [],
    ),
  })
  const selectedIds = bankSelection.selectedIds
  const skvSelectedIds = skvSelection.selectedIds

  const skvSelectedRows = useMemo(
    () => skvRows.filter((r) => skvSelectedIds.has(r.id)),
    [skvRows, skvSelectedIds],
  )

  // The subset of the selection that bulk Bokför can take: the button, the
  // confirmation summary and the submit all read this one list.
  const skvBookableSelectedRows = useMemo(
    () => splitSkattekontoBulk(skvSelectedRows, skvOpeningDate).bookable,
    [skvOpeningDate, skvSelectedRows],
  )

  const PAGE_SIZE = 200


  // Same sequence-guard pattern as fetchGenerationRef: only the newest
  // skattekonto fetch may write rows. A company switch bumps the sequence so a
  // response started under the previous company can never land its rows in
  // the new company's inbox, and overlapping refreshes resolve last-write-
  // correct instead of last-resolved-wins.
  const skvFetchSeqRef = useRef(0)
  const loadSkvRows = useCallback(async () => {
    const seq = ++skvFetchSeqRef.current
    // Connection health, fetched alongside the rows: any failure (extension
    // disabled, capability gate, not connected) just hides the banner.
    void (async () => {
      try {
        const res = await fetch('/api/extensions/ext/skatteverket/status')
        // Same guard as the rows below: a status response started under the
        // previous company must not set or clear the reconnect banner for
        // the new one.
        if (skvFetchSeqRef.current !== seq) return
        if (!res.ok) {
          setSkvNeedsReconnect(false)
          return
        }
        const s = (await res.json()) as SkvStatusLike
        if (skvFetchSeqRef.current !== seq) return
        // Shared reconnect predicate (lib/notices): the same decision the
        // skattekonto page and the Hem notice make, never a local variant.
        setSkvNeedsReconnect(skvStatusNeedsReconnect(s))
      } catch {
        if (skvFetchSeqRef.current !== seq) return
        setSkvNeedsReconnect(false)
      }
    })()
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/skattekonto/transaktioner')
      if (skvFetchSeqRef.current !== seq) return
      if (!res.ok) {
        setSkvRows([])
        return
      }
      const json = await res.json()
      if (skvFetchSeqRef.current !== seq) return
      // A skattekonto kept outside the books has no row here at all: its rows
      // are the owner's, not the company's transactions (skattekontoRowsInBooks).
      const booked = skattekontoRowsInBooks<SkattekontoTransactionWithSuggestion>(json.data)
      if (isSkattekontoLedgerAccount(json.data?.skattekonto_account)) setSkvAccount(json.data.skattekonto_account)
      setSkvOpeningDate(typeof json.data?.opening_balance_date === 'string' ? json.data.opening_balance_date : null)
      // Keep all booked SKV rows in state: inbox view filters to the open
      // rows (isOpenSkattekontoRow), history view shows all of them (matched
      // and unmatched) interleaved with bank tx by date.
      setSkvRows(booked)
    } catch {
      if (skvFetchSeqRef.current !== seq) return
      setSkvRows([])
    }
  }, [])

  // Rows were linked from the skattekonto cover answer or the line above.
  // A link books the row against an existing verifikat and moves no public.transactions
  // row: the listed balances (including unbooked rows) must be read again here.
  const handleSkvLinked = useCallback(() => {
    void loadSkvRows()
    refreshSkvLedgerProposals()
    refreshListedBalances()
  }, [loadSkvRows, refreshSkvLedgerProposals])

  const fetchTransactions = useCallback(async (
    showLoading = false,
    includeSkvRows = false,
    // Background refreshes (realtime echo) re-fetch the window the user has
    // already paged through instead of resetting to the first PAGE_SIZE rows:
    // an action after "Visa fler" must not collapse the loaded pages and
    // yank the scroll position.
    preserveWindow = false,
  ) => {
    if (!companyId) return
    const generation = ++fetchGenerationRef.current
    const windowSize = preserveWindow
      ? Math.max(pagedCountRef.current, PAGE_SIZE)
      : PAGE_SIZE
    if (showLoading) setIsLoading(true)
    if (includeSkvRows) void loadSkvRows()
    try {
      // Only the history window is narrowed server-side by the period filter.
      // The pending-backlog fetch and the pending count below stay UNSCOPED on
      // purpose (Swedish accounting review, PR #1545): BFL 5 kap requires
      // pending affarshandelser to be booked promptly, so every pending row
      // must stay in state regardless of the filter. The inbox applies the
      // period client-side and the footer surfaces what falls outside it.
      const windowPage = async (offset: number, limit: number) => {
        let windowQuery = supabase
          .from('transactions')
          .select(TRANSACTION_WINDOW_SELECT)
          .eq('company_id', companyId)
        if (periodBounds) {
          windowQuery = windowQuery.gte('date', periodBounds.start).lte('date', periodBounds.end)
        }
        // The list's sort, then the id tie-breaker that keeps offset paging
        // deterministic when many rows share a date (or amount); without it
        // .range() pages can skip or repeat tied rows.
        for (const { column, ascending } of txSortOrder(txSort)) {
          windowQuery = windowQuery.order(column, { ascending })
        }
        const { data, error } = await windowQuery.range(offset, offset + limit - 1)
        if (error) throw error
        return { data: ((data ?? []) as TransactionWithInvoice[]).map(withLivePointer) }
      }

      const [{ data: txData, error: txError }, pendingRows, ignoredRows] = await Promise.all([
        // A refresh after "Visa fler" reloads the whole window the user paged
        // through. One request is cut at 1,000 rows, which shrank a larger
        // window and hid the button although older rows remained, so the
        // window is collected in chunks.
        collectPages(windowPage, { want: windowSize }).then(
          ({ data }) => ({ data, error: null }),
          (error: unknown) => ({ data: null, error }),
        ),
        // The inbox is a worklist: it must contain every pending row, even ones
        // older than the newest-first window above. Falls back to null so the
        // page still renders the windowed rows if this fetch dies; the failure
        // is surfaced below, never silently absorbed (an inbox that renders as
        // complete while missing older pending rows would be a lie).
        fetchAllRows<TransactionWithInvoice>(({ from, to }) =>
          supabase
            .from('transactions')
            .select(TRANSACTION_LIST_SELECT)
            .eq('company_id', companyId)
            .is('is_business', null)
            .eq('is_ignored', false)
            .order('date', { ascending: false })
            .order('id', { ascending: true })
            .range(from, to),
        ).catch((error: unknown) => {
          console.error('[transactions] pending backlog fetch failed; inbox may be missing older rows', error)
          return null
        }),
        // Alla → Ignorerade promises every ignored row of the period, the
        // place the ignore texts send users to restore one (crm#1612), so
        // they all load, not only those inside the window. They are few.
        fetchAllRows<TransactionWithInvoice>(({ from, to }) => {
          let ignoredQuery = supabase
            .from('transactions')
            .select(TRANSACTION_WINDOW_SELECT)
            .eq('company_id', companyId)
            .eq('is_ignored', true)
          if (periodBounds) {
            ignoredQuery = ignoredQuery.gte('date', periodBounds.start).lte('date', periodBounds.end)
          }
          return ignoredQuery
            .order('date', { ascending: false })
            .order('id', { ascending: true })
            .range(from, to)
        }).then(
          (rows) => rows.map(withLivePointer),
          (error: unknown) => {
            console.error('[transactions] ignored rows fetch failed; Ignorerade may be missing older rows', error)
            return null
          },
        ),
      ])

      // A newer fetch (scope change, refresh) started while this one was in
      // flight: its results own the state now, so this response must not
      // apply. Its failure state is skipped too; the newer request reports
      // its own fate.
      if (fetchGenerationRef.current !== generation) return

      if (txError) {
        setLoadFailure('failed')
        return
      }

      // Partial load: the windowed rows render, but older pending (or
      // ignored) rows are absent. Say so instead of presenting a
      // complete-looking list.
      setLoadFailure(pendingRows === null || ignoredRows === null ? 'partial' : null)

      const rows = txData || []
      const windowIds = new Set(rows.map((r) => r.id))
      const olderPending = (pendingRows ?? []).filter((r) => !windowIds.has(r.id))
      // Never pending (the backlog excludes ignored rows), so no overlap there.
      const olderIgnored = (ignoredRows ?? []).filter((r) => !windowIds.has(r.id))
      const allRows = [...rows, ...olderPending, ...olderIgnored].sort((a, b) => b.date.localeCompare(a.date))
      const [{ invoiceMap, supplierInvoiceMap, voucherMap, rotRutByTransaction }, expensePayouts] = await Promise.all([
        fetchPotentialMatches(supabase, companyId, allRows),
        fetchExpensePayoutMatches(supabase, companyId, allRows),
      ])
      const expensePayoutMap = expensePayouts.byTransaction

      // Re-check after the second await: a scope change during the match
      // enrichment must also discard this response.
      if (fetchGenerationRef.current !== generation) return
      setHasOpenExpenseClaims(expensePayouts.people.length > 0)

      const transactionsWithInvoices: TransactionWithInvoice[] = allRows.map((t) => ({
        ...t,
        potential_expense_payout: expensePayoutMap.get(t.id),
        potential_invoice: t.potential_invoice_id ? invoiceMap[t.potential_invoice_id] : undefined,
        potential_supplier_invoice: t.potential_supplier_invoice_id
          ? supplierInvoiceMap[t.potential_supplier_invoice_id]
          : undefined,
        potential_rot_rut_payout: rotRutByTransaction.get(t.id),
        potential_voucher: t.potential_journal_entry_id
          ? voucherMap[t.potential_journal_entry_id]
          : undefined,
      }))

      setTransactions(transactionsWithInvoices)
      pagedCountRef.current = rows.length
      windowSortRef.current = txSort
      setWindowEdge(rows.length >= windowSize ? { date: rows[rows.length - 1].date, amount: rows[rows.length - 1].amount, sort: txSort } : null)
      setHasMore(rows.length >= windowSize)
      setLoadMoreFailed(false)

    } finally {
      // Only the newest request may touch the skeleton: a stale one must not
      // clear what a newer showLoading request just put up. The newest always
      // clears it (even non-showLoading refreshes, whose superseded
      // predecessor may have left it up).
      if (fetchGenerationRef.current === generation) setIsLoading(false)
    }
  }, [companyId, loadSkvRows, periodBounds, supabase, txSort])
  // The refresh loop below reads the newest fetchTransactions through this
  // ref: a queued pass after a sort click must fetch in the new sort, and
  // refreshTransactions stays stable so the realtime channel is not torn
  // down on every click.
  const fetchTransactionsRef = useRef(fetchTransactions)
  useEffect(() => {
    fetchTransactionsRef.current = fetchTransactions
  }, [fetchTransactions])

  const refreshTransactions = useCallback(async () => {
    if (!companyId) return
    if (refreshTransactionsInFlightRef.current) {
      refreshTransactionsQueuedRef.current = true
      return
    }

    refreshTransactionsInFlightRef.current = true
    try {
      do {
        refreshTransactionsQueuedRef.current = false
        await fetchTransactionsRef.current(false, false, true)
      } while (refreshTransactionsQueuedRef.current)
    } finally {
      refreshTransactionsInFlightRef.current = false
      refreshTransactionsQueuedRef.current = false
    }
  }, [companyId])

  // True when a page landed and more remain: "Sök i alla" pages on while it is.
  async function loadMoreTransactions(): Promise<boolean> {
    if (!companyId) return false
    // The window in state was paged in another sort (its refetch has not
    // landed): load the first window of the new sort instead of appending.
    const windowSort = windowSortRef.current
    if (windowSort && (windowSort.column !== txSort.column || windowSort.direction !== txSort.direction)) {
      await fetchTransactions(false)
      return false
    }
    // Claims the generation: a scope change mid-request discards this page
    // instead of appending old-scope rows and corrupting the paging offsets.
    const generation = ++fetchGenerationRef.current
    setIsLoadingMore(true)
    setLoadMoreFailed(false)
    try {
      // Offset counts only the contiguous newest-first window, not the older
      // pending rows merged into state for the inbox.
      const offset = pagedCountRef.current
      let pageQuery = supabase
        .from('transactions')
        .select(TRANSACTION_WINDOW_SELECT)
        .eq('company_id', companyId)
      // Same period scope as the initial window fetch: mixed-scope pages would
      // corrupt the offset bookkeeping.
      if (periodBounds) {
        pageQuery = pageQuery.gte('date', periodBounds.start).lte('date', periodBounds.end)
      }
      // Same stable order as the initial window fetch: offset paging over a
      // date-only order can skip or repeat same-date rows between pages.
      for (const { column, ascending } of txSortOrder(txSort)) {
        pageQuery = pageQuery.order(column, { ascending })
      }
      const { data: txData, error: txError } = await pageQuery.range(offset, offset + PAGE_SIZE - 1)

      if (fetchGenerationRef.current !== generation) return false
      if (txError || !txData) {
        setLoadMoreFailed(true)
        return false
      }

      const pageRows = (txData as TransactionWithInvoice[]).map(withLivePointer)

      const [{ invoiceMap, supplierInvoiceMap, voucherMap, rotRutByTransaction }, expensePayouts] = await Promise.all([
        fetchPotentialMatches(supabase, companyId, pageRows),
        fetchExpensePayoutMatches(supabase, companyId, pageRows),
      ])
      const expensePayoutMap = expensePayouts.byTransaction

      // Same staleness rule after the enrichment await: a newer fetch has
      // already reset the offsets.
      if (fetchGenerationRef.current !== generation) return false

      // The offsets move only once the page is sure to land, so a failed
      // read or enrichment leaves "Ladda fler" asking for the same page.
      pagedCountRef.current += txData.length
      setWindowEdge(txData.length >= PAGE_SIZE ? { date: txData[txData.length - 1].date, amount: txData[txData.length - 1].amount, sort: txSort } : null)
      setHasMore(txData.length >= PAGE_SIZE)

      const newTransactions: TransactionWithInvoice[] = pageRows.map((t) => ({
        ...t,
        potential_expense_payout: expensePayoutMap.get(t.id),
        potential_invoice: t.potential_invoice_id ? invoiceMap[t.potential_invoice_id] : undefined,
        potential_supplier_invoice: t.potential_supplier_invoice_id
          ? supplierInvoiceMap[t.potential_supplier_invoice_id]
          : undefined,
        potential_rot_rut_payout: rotRutByTransaction.get(t.id),
        potential_voucher: t.potential_journal_entry_id
          ? voucherMap[t.potential_journal_entry_id]
          : undefined,
      }))

      // The page may overlap pending rows already merged into state: keep the
      // existing row (it may carry local edits) and drop the duplicate.
      setTransactions((prev) => {
        const prevIds = new Set(prev.map((t) => t.id))
        return [...prev, ...newTransactions.filter((t) => !prevIds.has(t.id))]
      })
      return txData.length >= PAGE_SIZE
    } catch {
      if (fetchGenerationRef.current === generation) setLoadMoreFailed(true)
      return false
    } finally {
      setIsLoadingMore(false)
    }
  }

  // "Sök i alla": a search in Alla reads only the rows loaded so far, so this
  // reads the next pages, one after the other, at most SEARCH_ALL_PAGE_LIMIT
  // a press (readSearchPages). When older rows remain after them the list
  // says again how many rows the search covers and offers the button again,
  // so the person decides to go on. A failed page, a newer fetch (company,
  // year or sort change, a refresh), a change to the search, leaving Alla or
  // leaving the page ends the run at once: no further page is read, the
  // button is free again, and what landed stays. Nothing else waits on it.
  const [loadingAll, setLoadingAll] = useState<{ run: number; term: string } | null>(null)
  const isLoadingAll = loadingAll !== null && loadingAll.term === searchTerm && mode === 'history'
  const loadAllRunRef = useRef(0)
  useEffect(() => {
    const runs = loadAllRunRef
    return () => {
      runs.current++
      setLoadingAll(null)
    }
  }, [searchTerm, mode])
  async function loadAllTransactions() {
    const run = ++loadAllRunRef.current
    setLoadingAll({ run, term: searchTerm })
    try {
      await readSearchPages(loadMoreTransactions, () => run === loadAllRunRef.current)
    } finally {
      setLoadingAll((current) => (current?.run === run ? null : current))
    }
  }

  // Underlag-status enrichment for booked rows. Per 150-id chunk
  // (PostgREST .in() URL-length convention, see lib/worklist/categories.ts):
  // the JEs' source types, then the verifikat list's own underlag verdict
  // (countUnderlagForJournalEntries: a current document, a supplier or
  // customer invoice's hänvisning under BFL 5 kap 7 §, the booked körjournal
  // trips behind a milersättning verifikat, or an "Inget underlag krävs"
  // waiver), the TS mirror of the verifikat_without_documents RPC.
  // Incremental: only fetches JE ids not yet requested, so
  // loadMoreTransactions pages are covered without refetching.
  // Soft-fails to "no badges" on error.
  useEffect(() => {
    if (!companyId) return
    if (requestedJeIdsRef.current.companyId !== companyId) {
      requestedJeIdsRef.current = { companyId, ids: new Set() }
      setJeUnderlagStatus({})
      setRuleBookedIds(new Set())
    }
    const requested = requestedJeIdsRef.current.ids
    const newIds = Array.from(
      new Set(
        transactions
          .map((tx) => tx.journal_entry_id)
          .filter((id): id is string => !!id && !requested.has(id)),
      ),
    )
    if (newIds.length === 0) return
    newIds.forEach((id) => requested.add(id))

    ;(async () => {
      const IN_CLAUSE_CHUNK = 150
      const merged: Record<string, JeUnderlagStatus> = {}
      const byRule: string[] = []
      for (let i = 0; i < newIds.length; i += IN_CLAUSE_CHUNK) {
        const chunk = newIds.slice(i, i + IN_CLAUSE_CHUNK)
        // A failed counts read leaves this chunk's verdict UNKNOWN: 'missing'
        // would be a false warning and 'has' a false pass, so the chunk gets
        // no badges while the remaining chunks still get theirs. Only UUIDs
        // reach the counts, which interpolate them into an .or() string.
        const [entriesRes, counted] = await Promise.all([
          supabase
            .from('journal_entries')
            .select('id, source_type, committed_actor_type, committed_actor_label')
            // Same posted-only scope as countVerifikatMissingDocument:
            // reversed/corrected entries fall out of the result set and the
            // row renders no badge: a storno'd verifikation must never grow
            // an "Underlag saknas" attach affordance.
            .eq('status', 'posted')
            .in('id', chunk)
            .eq('company_id', companyId),
          countUnderlagForJournalEntries(supabase, companyId, chunk.filter((id) => UUID_RE.test(id))).catch(() => null), // soft-fail: this chunk gets no badge, as on a failed entries read above
        ])
        // Soft-fail: keep the chunks that already succeeded.
        if (entriesRes.error) break
        byRule.push(...(entriesRes.data ?? []).filter(bookedByRule).map((entry) => entry.id))
        if (!counted) continue
        const jeIdsWithDocs = new Set([
          ...Object.keys(counted.counts),
          ...Object.keys(counted.invoice_references),
          ...Object.keys(counted.mileage_references),
        ])
        const exemptIds = new Set(Object.keys(counted.no_doc_required))
        Object.assign(
          merged,
          computeJeUnderlagStatus(entriesRes.data ?? [], jeIdsWithDocs, exemptIds),
        )
      }
      // The merge is an idempotent keyed write, so it stays valid across
      // unrelated transactions-state changes (booking a row, deletes,
      // load-more); only a company switch invalidates it. No cleanup-based
      // cancellation: that would orphan ids already marked as requested.
      if (requestedJeIdsRef.current.companyId !== companyId) return
      if (Object.keys(merged).length > 0) setJeUnderlagStatus((prev) => ({ ...prev, ...merged }))
      if (byRule.length > 0) setRuleBookedIds((prev) => new Set([...prev, ...byRule]))
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transactions, companyId])

  /**
   * Read the rows the person can see before they open one.
   *
   * The ten-minute cron reads the newest transactions fleet-wide; this covers
   * what is on screen right now (an older row, or one whose receipt arrived
   * after its read). Sequential and capped, so a long list is never a burst
   * of model calls, and it stops on the first refusal: an installation with
   * no AI backend answers 503 once and is then left alone.
   */
  // The rows worth reading ahead: the top of the list, unbooked, without a
  // fresh read. A string key, so a refetch that lands the same rows does not
  // start the sweep again.
  const warmKey = useMemo(() => {
    const warmed = warmedReadsRef.current.companyId === companyId ? warmedReadsRef.current.ids : new Set<string>()
    return transactions
      .slice(0, ASSISTANT_WARM_WINDOW)
      .filter(
        (tx) =>
          tx.is_business === null &&
          !tx.journal_entry_id &&
          !tx.is_ignored &&
          !warmed.has(tx.id) &&
          !(assistantReadsRef.current[tx.id] && readIsFresh(assistantReadsRef.current[tx.id], tx)),
      )
      .slice(0, ASSISTANT_WARM_LIMIT)
      .map((tx) => tx.id)
      .join(',')
  }, [companyId, transactions])

  useEffect(() => {
    if (!companyId || !warmKey || !canAskAssistant) return
    if (warmedReadsRef.current.companyId !== companyId) {
      warmedReadsRef.current = { companyId, ids: new Set() }
      assistantReadsRef.current = {}
    }
    const warmed = warmedReadsRef.current.ids
    const pending = warmKey.split(',').map((id) => transactions.find((tx) => tx.id === id)).filter((tx): tx is TransactionWithInvoice => !!tx)

    // The sweep is background work: it waits for the browser to be idle and
    // the tab to be visible, so it never competes with the list's own paint.
    let cancelled = false
    const run = async () => {
      for (const tx of pending) {
        if (cancelled || document.visibilityState !== 'visible') return
        warmed.add(tx.id)
        try {
          const res = await fetch('/api/agent/categorize', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transaction_id: tx.id }),
          })
          if (!res.ok) return
          const body = (await res.json()) as { data?: AssistantRead }
          if (cancelled || !body.data) return
          assistantReadsRef.current[tx.id] = body.data
        } catch {
          // a warm-up only: the review opens without a prepared read
          return
        }
      }
    }
    const idle = typeof window.requestIdleCallback === 'function'
      ? window.requestIdleCallback(() => void run(), { timeout: 2000 })
      : window.setTimeout(() => void run(), 1000)
    return () => {
      cancelled = true
      if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idle as number)
      else window.clearTimeout(idle as number)
    }
    // The key already encodes the rows; re-running on the list's identity
    // would walk the backlog on every realtime echo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, warmKey, canAskAssistant])

  // The initial fetch waits for the app-wide year to restore. Fetching at
  // mount used to race the restore: an unscoped fetch painted the list, the
  // restore re-created fetchTransactions and re-ran this effect with a second
  // skeleton takeover, so every visit flashed list → skeleton → list.
  const fyReady = fiscalScope.ready
  // Whether anything is on screen, readable from the effect without making
  // row state a dependency (which would refetch on every row patch).
  const hasRowsRef = useRef(false)
  useEffect(() => {
    hasRowsRef.current = transactions.length > 0 || skvRows.length > 0
  }, [transactions, skvRows])
  const lastFetchCompanyRef = useRef<string | null>(null)
  // Subtle "refreshing" cue next to the period chip while a scope change
  // refetches behind the rendered list. Sequence-guarded so overlapping
  // scope changes can't clear the cue early.
  const [isScopeRefreshing, setIsScopeRefreshing] = useState(false)
  const scopeRefreshSeqRef = useRef(0)

  // Page state must not survive a company switch (React's
  // adjust-state-on-prop-change pattern). The app-wide year resets itself:
  // fiscalScope.ready is false until the new company's year is restored,
  // which holds the fetch effect below.
  const [scopeCompanyId, setScopeCompanyId] = useState<string | null>(companyId)
  if (scopeCompanyId !== companyId) {
    setScopeCompanyId(companyId)
    setShowAllYears(false)
    // A scope refresh in flight belongs to the old company: invalidate its
    // finally-guard and drop the cue.
    scopeRefreshSeqRef.current++
    setIsScopeRefreshing(false)
    // Data boundary: the previous company's rows must neither render for the
    // new one (the takeover fetch is async; until it resolves the old rows
    // would sit under the new company's header) nor land later from a fetch
    // still in flight. Clearing rows + bumping both fetch sequences closes
    // both holes; the counts and paging state describe the cleared rows, so
    // they reset with them.
    setTransactions([])
    setSkvRows([])
    setWindowEdge(null)
    windowSortRef.current = null
    setHasMore(false)
    pagedCountRef.current = 0
    fetchGenerationRef.current++
    skvFetchSeqRef.current++
    // The same boundary for the suggestions: the batch in flight is cancelled
    // here, before its answer can land, and the answers, the company's
    // one-click switch and the asking start over for the new company.
    suggestionRunRef.current?.controller.abort()
    suggestionRunRef.current = null
    setTemplateSuggestions({})
    setSalaryPayouts({})
    setSalaryRunsToBook({})
    setDirectBooking(null)
    setSuggestionsAsked(new Set())
    setSuggestionReach(SUGGESTION_FIRST_REACH)
    setSuggestionsStoppedIn(null)
  }

  // Fetch the page whenever the scope changes (mount, company switch, period
  // change). The skeleton takeover is reserved for an empty or foreign list:
  // a period change refetches BEHIND the rendered rows, whose client-side
  // isWithinBounds filters already show the new scope correctly.
  useEffect(() => {
    if (!fyReady) return
    const companySwitched = lastFetchCompanyRef.current !== companyId
    lastFetchCompanyRef.current = companyId
    if (companySwitched || !hasRowsRef.current) {
      void fetchTransactions(true, true)
      return
    }
    const seq = ++scopeRefreshSeqRef.current
    setIsScopeRefreshing(true)
    void fetchTransactions(false, true).finally(() => {
      if (scopeRefreshSeqRef.current === seq) setIsScopeRefreshing(false)
    })
  }, [companyId, fetchTransactions, fyReady])

  useEffect(() => {
    if (!companyId) return

    let cancelled = false

    const refreshFromRealtime = async () => {
      if (cancelled) return
      // The nav badge has no channel of its own any more: this one, live
      // while the user looks at the inbox, moves it.
      refreshWorklistBadges()
      // A synced payment to the skattekonto bankgiro lowers what a negative
      // saldo still lacks: read the due again with the rows.
      reloadSkvPayment()
      // A booking or an undo, here or elsewhere, moves the booked balance beside each account.
      refreshListedBalances()
      await refreshTransactions()
    }

    const channel = supabase
      .channel(`transactions:list:${companyId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'transactions',
          filter: `company_id=eq.${companyId}`,
        },
        () => {
          void refreshFromRealtime()
        },
      )
    const stopJoin = subscribeAsUser(supabase, channel)

    return () => {
      cancelled = true
      stopJoin()
      void supabase.removeChannel(channel)
    }
  }, [companyId, refreshTransactions, reloadSkvPayment, supabase])

  // Scroll the targeted row into view when arriving via
  // /transactions?highlight=<id>. Callers are inbox "Öppna transaktionen",
  // payment-booking dialog, and supplier-invoice cross-link: all "go look
  // at this row", not "start booking". The legacy auto-open-template-picker
  // behavior was removed in v5: booking happens in the inbox workspace now.
  // Runs once per distinct highlight id so closing/scrolling away doesn't
  // re-trigger it.
  useEffect(() => {
    if (!highlightId) return
    if (handledHighlightRef.current === highlightId) return
    if (transactions.length === 0 && skvRows.length === 0) return
    const tx = transactions.find((t) => t.id === highlightId)
    // A verifikat's "Visa transaktion" can also point at a skattekonto row.
    const skvRow = tx ? null : skvRows.find((r) => r.id === highlightId)
    if (!tx && !skvRow) return
    handledHighlightRef.current = highlightId

    // The inbox never renders a row that is already booked or ignored, and a
    // link from a verifikat lands on exactly such a row: widen to the history
    // view, in memory only, so the deep link has something to scroll to.
    const outsideInbox = tx
      ? tx.is_business !== null || tx.is_ignored
      : Boolean(skvRow?.journal_entry_id || skvRow?.is_ignored)
    if (outsideInbox && mode === 'inbox') setMode('history')
    // The history chip must show it too: an ignored row lives under
    // Ignorerade, which also reaches past the loaded window (crm#1612).
    if (outsideInbox) setHistoryFilter(tx?.is_ignored ? 'ignored' : 'all')

    // A deep link must land on a visible row: when the remembered source
    // filter would hide the highlighted transaction, widen to 'all' in
    // memory only (storage keeps the user's choice for the next visit).
    // Checked against the WANTED filter, not the effective one: transactions
    // can load before cash accounts, when the effective filter is still 'all'
    // but the wanted one would hide the row the moment the accounts arrive.
    // 'all' rather than acct:<id> because it also covers rows with a null
    // cash_account_id.
    // Skattekonto rows belong to no cash account, so any bank-side
    // narrowing hides them.
    const hiddenByFilter = tx
      ? sourceFilter === 'skatteverket' ||
        (sourceFilter.startsWith('acct:') &&
          tx.cash_account_id !== sourceFilter.slice('acct:'.length)) ||
        (sourceFilter === 'bank:other' && tx.cash_account_id != null)
      : sourceFilter !== 'all' && sourceFilter !== 'skatteverket'
    if (hiddenByFilter) setSourceFilter('all')

    // The same for the räkenskapsår: a row dated outside the app-wide year
    // (Saknas looks back over a rolling window, not a year) widens this visit
    // to every year, as the footer's "Visa alla" does, without moving the
    // year chosen beside the company name.
    const rowDate = tx ? tx.date : skvRow?.transaktionsdatum
    if (rowDate && !isWithinBounds(rowDate, periodBounds)) setShowAllYears(true)

    // Defer the scroll until React has committed the list to the DOM.
    // Without rAF the data-tx-id node may not exist yet when this fires
    // immediately after fetchTransactions resolves.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-tx-id="${highlightId}"]`)
        if (el && 'scrollIntoView' in el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      })
    })

    // The row's suggested match, whichever kind it is, in the dialog its own
    // button opens (Att bokföra sends its suggested rows here).
    const dialog = openMatchOnHighlight && tx ? suggestedMatchDialog(tx) : null
    if (tx && dialog) {
      setSelectedTransaction(tx)
      if (dialog === 'rot_rut') setRotRutMatchDialogOpen(true)
      else if (dialog === 'expense_payout') setExpensePayoutDialogOpen(true)
      else setMatchDialogOpen(true)
    }
  }, [highlightId, mode, openMatchOnHighlight, periodBounds, skvRows, sourceFilter, transactions])

  // Suggestions for the unbooked bank rows the list shows, in the order it
  // shows them (lib/transactions/suggestion-batches.ts): one batch of the
  // route's size at a time, each row once per company, only within the reach,
  // never while the tab is hidden, and no further batch in a scope after a
  // failed one (the rows answered so far keep their suggestions). Every
  // answer is merged into what is there.
  const suggestionShownIds = useMemo(
    () => inboxOnScreen.flatMap((item) => (item.source === 'bank' && !exitingIds.has(item.data.id) ? [item.data.id] : [])),
    [exitingIds, inboxOnScreen],
  )
  const suggestionBatchKey = useMemo(
    () => nextSuggestionBatch(suggestionShownIds, suggestionsAsked, suggestionReach).join(','),
    [suggestionReach, suggestionShownIds, suggestionsAsked],
  )
  // A batch belongs to the company, year and account the list showed when it
  // was asked: a change of any of them cancels it, so its answer is never
  // written under another. A search or a sort keeps the scope.
  const suggestionScope = `${companyId ?? ''}|${periodBounds ? `${periodBounds.start}:${periodBounds.end}` : 'all'}|${effectiveSourceFilter}`
  const tabVisible = useSyncExternalStore(subscribeTabVisibility, tabIsVisible, tabVisibleOnServer)
  useEffect(() => {
    const running = suggestionRunRef.current
    if (running && running.scope !== suggestionScope) {
      running.controller.abort()
      suggestionRunRef.current = null
    }
    // One batch in flight: its answer changes the asked set, which runs this
    // again for the next one, read from the list as it stands then. The set
    // is a dependency of its own: when the reach moved while the batch was in
    // flight, the next batch is already the one the key names, and the key
    // stays the same string when the batch lands.
    if (suggestionRunRef.current) return
    if (!companyId || !tabVisible || !suggestionBatchKey || suggestionsStoppedIn === suggestionScope) return
    const ids = suggestionBatchKey.split(',')
    const scope = suggestionScope
    const forgetsAtSend = suggestionForgetsRef.current
    const controller = new AbortController()
    suggestionRunRef.current = { scope, controller }
    void (async () => {
      let answer: SuggestCategoriesAnswer | null = null
      try {
        const response = await fetch('/api/transactions/suggest-categories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction_ids: ids }),
          signal: controller.signal,
        })
        if (response.ok) answer = (await response.json()) as SuggestCategoriesAnswer
      } catch {
        // Cancelled, or the network failed: told apart below.
      }
      if (controller.signal.aborted) return
      suggestionRunRef.current = null
      if (!answer) {
        // Non-critical: the list books without a suggestion. Not asked again
        // in this scope, so a failing route is never called in a loop.
        setSuggestionsStoppedIn(scope)
        return
      }
      const data = answer
      if (data.template_suggestions) setTemplateSuggestions((prev) => ({ ...prev, ...data.template_suggestions }))
      if (data.salary_payouts) {
        // One leg, one row across batches too (mergeSalaryRunPayouts).
        const rows = new Map(transactions.map((tx) => [tx.id, tx]))
        setSalaryPayouts((prev) => mergeSalaryRunPayouts(prev, data.salary_payouts ?? {}, (id) => rows.get(id)))
      }
      if (data.salary_runs_to_book) setSalaryRunsToBook((prev) => ({ ...prev, ...data.salary_runs_to_book }))
      if (data.direct_booking) setDirectBooking(data.direct_booking)
      if (data.assistant_reads) Object.assign(assistantReadsRef.current, data.assistant_reads)
      // A booking that made a verifikat while this batch was in flight may
      // have changed its answers: they are shown, and its rows asked again.
      const askedBeforeABooking = suggestionForgetsRef.current !== forgetsAtSend
      setSuggestionsAsked((prev) => {
        const next = new Set(prev)
        if (!askedBeforeABooking) for (const id of ids) next.add(id)
        return next
      })
    })()
  }, [companyId, suggestionBatchKey, suggestionScope, suggestionsAsked, suggestionsStoppedIn, tabVisible, transactions])
  // A booking that made a verifikat may teach a counterpart that changes
  // what the rows near the person are offered: those rows (at most
  // SUGGESTION_FIRST_REACH, forgetNearSuggestions) are asked for once more,
  // through the same one-at-a-time batches. Called once per booking, and
  // once for a whole batch booking. The count (suggestionForgetsRef) tells a
  // batch in flight that it was asked before the booking.
  function askNearSuggestionsAgain() {
    suggestionForgetsRef.current++
    setSuggestionsAsked((prev) => forgetNearSuggestions(prev, suggestionShownIds, suggestionReach))
  }
  // Leaving the page cancels the batch in flight.
  useEffect(() => {
    const run = suggestionRunRef
    return () => {
      run.current?.controller.abort()
      run.current = null
    }
  }, [])
  // The reach moves a batch further for each batch whose first row is on
  // screen or above it (advanceSuggestionReach). Read on any scroll (the
  // page panel scrolls, not the window), at most once a frame, and once when
  // the list, the reach or the view changes.
  useEffect(() => {
    if (!suggestionReachMarker(suggestionShownIds, suggestionReach)) return
    const reach = suggestionReach
    const shown = suggestionShownIds
    const reached = (rowId: string) => {
      const row = document.querySelector(`[data-tx-id="${rowId}"]`)
      return !!row && row.getBoundingClientRect().top < window.innerHeight
    }
    let frame = 0
    const check = () => {
      frame = 0
      const next = advanceSuggestionReach(shown, reach, reached)
      if (next !== reach) setSuggestionReach((current) => (current === reach ? next : current))
    }
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(check)
    }
    onScroll()
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true })
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [mode, suggestionReach, suggestionShownIds])

  const handleCategorize: CategorizeHandler = async (id, isBusiness, category, vatTreatment, accountOverride, templateId, inboxItemId, dimensions, vatAmount) => {
    const outcome = await runCategorize({ id, isBusiness, category, vatTreatment, accountOverride, templateId, inboxItemId, dimensions, vatAmount, confirmNoMatch: false })
    return outcome.journalEntryId
  }

  /**
   * The shared tail of a successful booking: exit animation, unbooked-count
   * decrement, the outcome toast with its Ångra action, and the state patch
   * that lands the row in its booked shape.
   *
   * Both booking paths run this. The counterparty-template path used to do
   * only `setExitingIds().add(id)`, so a successful booking gave no
   * confirmation, no undo and no count decrement, and the id was never removed
   * from exitingIds again: an undo would have restored the row's data while
   * leaving it filtered out of the inbox.
   */
  // The one place that calls the storno endpoint (pinned by
  // booking-feedback-parity.test.ts): the per-row Ångra action and the batch
  // "Ångra alla" both route through it.
  const undoCategorize = (id: string) =>
    fetch(`/api/transactions/${id}/uncategorize`, { method: 'POST' })

  // Rows whose booking was undone while finishBooking's 350ms patch was still
  // pending. The per-row Ångra covers this with a closure-local flag, but
  // "Ångra alla" (undoBatchCategorize) cannot reach those closures: without a
  // shared record its undo patch could land first and the timer then re-apply
  // the booked shape, pointing journal_entry_id at a storno-reversed entry.
  // Ids are removed again when a new booking for the row starts, so a
  // re-booked row still gets its delayed patch.
  const undoneIdsRef = useRef<Set<string>>(new Set())

  function finishBooking(args: {
    id: string
    isBusiness: boolean
    category?: TransactionCategory
    journalEntryId?: string | null
    journalEntryCreated?: boolean
    journalEntryError?: string | null
    // Batch rows: keep the exit animation, count decrement and state patch,
    // but leave the narration to the caller's single aggregate toast instead
    // of stacking one toast per row.
    silent?: boolean
    /** What was booked and why, for a booking that skipped the review. */
    narration?: string
    warnings?: AnswerWarning[]
  }) {
    const { id, isBusiness, category, journalEntryId, journalEntryCreated, journalEntryError, silent, narration, warnings } = args
    // A completed Ångra must win over the delayed patch below. The undo has
    // already storno-reversed the verifikat server-side, so re-applying the
    // booked shape afterwards would show a journal_entry_id that no longer
    // represents a live entry.
    let undone = false
    // A fresh booking supersedes any earlier undo of the same row: without
    // this, a row booked again after an Ångra would skip its delayed patch.
    undoneIdsRef.current.delete(id)

    setExitingIds((prev) => new Set(prev).add(id))
    // A batch row leaves this to the batch, which asks once for all of them.
    if (journalEntryCreated && !silent) askNearSuggestionsAgain()
    // Only a booking that reached the ledger moves the booked balance.
    if (journalEntryCreated) refreshListedBalances()

    if (silent) {
      // No per-row toast: fall through to the delayed state patch below.
    } else if (journalEntryCreated) {
      toast({
        ...outcomeToast({ title: 'Bokförd', description: narration }, warnings, errorLocale),
        action: (
          <ToastAction altText="Ångra kategorisering" onClick={async () => {
            try {
              const undoRes = await undoCategorize(id)
              if (undoRes.ok) {
                undone = true
                undoneIdsRef.current.add(id)
                refreshListedBalances()
                setTransactions((prev) =>
                  prev.map((t) =>
                    t.id === id
                      ? { ...t, is_business: null, category: null as unknown as TransactionCategory, journal_entry_id: null }
                      : t
                  )
                )
                toast({ title: t('undone_title'), description: t('undone_description') })
              } else {
                const errData = await undoRes.json()
                toast({
                  title: 'Kunde inte ångra',
                  description: getErrorMessage(errData, { context: 'transaction', statusCode: undoRes.status }),
                  variant: 'destructive',
                })
              }
            } catch {
              toast({ title: t('undo_failed_title'), description: t('undo_failed_description'), variant: 'destructive' })
            }
          }}>
            Ångra
          </ToastAction>
        ),
      })
    } else if (journalEntryError) {
      toast({ title: 'Delvis bokförd', description: `Verifikat kunde inte skapas: ${journalEntryError}`, variant: 'destructive' })
    } else {
      toast({ title: t('partially_booked_title'), description: t('partially_booked_description') })
    }

    // Update transaction in state after a brief delay for animation. Clearing
    // the id from exitingIds is what makes an Ångra later put the row back in
    // the inbox instead of leaving it invisible.
    setTimeout(() => {
      // Both undo records gate the patch: the closure-local flag (per-row
      // Ångra) and the shared ref ("Ångra alla", which runs outside this
      // closure). The exitingIds/processingId cleanup below always runs.
      if (!undone && !undoneIdsRef.current.has(id)) {
        setTransactions((prev) =>
          prev.map((tx) =>
            tx.id === id
              ? {
                  ...tx,
                  is_business: isBusiness,
                  ...(category ? { category } : {}),
                  ...(journalEntryId ? { journal_entry_id: journalEntryId } : {}),
                }
              : tx
          )
        )
      }
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      // Only this row's spinner: the shared helper must not clear another
      // transaction's in-flight state.
      setProcessingId((prev) => (prev === id ? null : prev))
    }, 350)
  }

  // The question of one row's booking (filedVatConfirm), answered before the
  // booking returns. A question still open is let go (answered no) first.
  function askBookingQuestion(warnings: VoucherWarning[]): Promise<boolean> {
    filedVatAnswerRef.current?.(false)
    return new Promise((resolve) => {
      filedVatAnswerRef.current = resolve
      setFiledVatConfirm({ warnings })
    })
  }
  function answerBookingQuestion(confirmed: boolean) {
    const resolve = filedVatAnswerRef.current
    filedVatAnswerRef.current = null
    setFiledVatConfirm(null)
    resolve?.(confirmed)
  }

  async function runCategorize(args: {
    id: string
    isBusiness: boolean
    category?: TransactionCategory
    vatTreatment?: VatTreatment
    /** The basis box of a reverse charge the proposal names (ruta 21 or 22): sent as reverse_charge_kind. */
    reverseChargeKind?: ReverseChargeKind
    accountOverride?: string
    templateId?: string
    /** A learned counterpart rule: the server books its stored lines. */
    counterpartyTemplateId?: string
    /** A clearing record (a payout): the server books the record's own lines. */
    clearingRef?: { proposer: string; ref: string }
    /** The suggestion the booking started from, recorded in suggestion_log. */
    proposalId?: string
    /** false: the row's one click; true: booked from Granska bokföring. Sent as review_shown. */
    reviewShown?: boolean
    /** Bokför valda: no booking's review seen, so a booking a block matches is refused (in_bulk). */
    inBulk?: boolean
    /** The server sent a one click to its review (TX_CATEGORIZE_REVIEW_REQUIRED): open it instead of a failure toast. */
    onReviewRequired?: () => void
    inboxItemId?: string
    dimensions?: Record<string, string>
    /** The underlag's moms (transaction currency): sent as vat_amount. */
    vatAmount?: number
    confirmNoMatch: boolean
    /** The person's word that the VAT on the underlag is foreign VAT charged in error: sent as confirm_foreign_seller_vat (crm#1765). */
    confirmForeignSellerVat?: boolean
    /** The person's answer to the filed-momsperiod warning: sent as confirm_filed_vat_period. */
    confirmFiledVatPeriod?: boolean
    /** The warning codes the person confirmed (VOUCHER_NEEDS_CONFIRMATION): sent as acknowledged_warnings. */
    acknowledgedWarnings?: string[]
    // Set after the user confirms the booking-time duplicate warning. force
    // bypasses the guard; the bypass is bound to the reviewed candidate's
    // voucher (journal_entry_id), present on both a sibling-transaction and a
    // ledger-only voucher candidate.
    force?: boolean
    expectedDuplicateJournalEntryId?: string
    // Batch rows: the caller narrates the outcome once for the whole batch,
    // so the per-row success toast (finishBooking) and the generic per-row
    // failure toast stay quiet. Interactive escalations (match suggestions,
    // duplicate warning, activate-account) keep their dialogs/actions: they
    // are the only way forward for those rows.
    silent?: boolean
    /** What was booked and why, shown on the Bokförd toast of a booking that skipped the review. */
    narration?: string
    // ok distinguishes "the server accepted the categorization" from "nothing
    // happened". A 2xx with a null journal_entry_id is a real success (e.g. an
    // already-categorized flag flip), so the id alone cannot carry that signal:
    // the batch aggregate would count the row as failed after finishBooking
    // already animated it out of the inbox. deferredDuplicate is the third
    // state: a silent row the duplicate guard flagged, parked for the batch's
    // single confirmation and therefore neither booked nor failed.
  }): Promise<BatchCategorizeOutcome> {
    const { id, isBusiness, category, vatTreatment, reverseChargeKind, accountOverride, templateId, counterpartyTemplateId, clearingRef, proposalId, reviewShown, inBulk, onReviewRequired, inboxItemId, dimensions, vatAmount, confirmNoMatch, confirmForeignSellerVat, confirmFiledVatPeriod, acknowledgedWarnings, force, expectedDuplicateJournalEntryId, silent, narration } = args
    try {
      setProcessingId(id)
      const response = await fetch(`/api/transactions/${id}/categorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_business: isBusiness,
          category,
          vat_treatment: vatTreatment,
          ...(reverseChargeKind ? { reverse_charge_kind: reverseChargeKind } : {}),
          account_override: accountOverride,
          template_id: templateId,
          ...(counterpartyTemplateId ? { counterparty_template_id: counterpartyTemplateId } : {}),
          ...(clearingRef ? { clearing_ref: clearingRef } : {}),
          ...(proposalId ? { proposal_id: proposalId } : {}),
          ...(reviewShown !== undefined ? { review_shown: reviewShown } : {}),
          ...(inBulk ? { in_bulk: true } : {}),
          inbox_item_id: inboxItemId,
          ...(dimensions && Object.keys(dimensions).length > 0 ? { dimensions } : {}),
          ...(vatAmount != null ? { vat_amount: vatAmount } : {}),
          ...(confirmNoMatch ? { confirm_no_match: true } : {}),
          ...(confirmForeignSellerVat ? { confirm_foreign_seller_vat: true } : {}),
          ...(confirmFiledVatPeriod ? { confirm_filed_vat_period: true } : {}),
          ...(acknowledgedWarnings && acknowledgedWarnings.length > 0 ? { acknowledged_warnings: acknowledgedWarnings } : {}),
          ...(force && expectedDuplicateJournalEntryId
            ? { force: true, expected_duplicate_journal_entry_id: expectedDuplicateJournalEntryId }
            : {}),
        }),
      })

      const result = await response.json()
      if (!response.ok) {
        if (result?.error?.code === 'TX_CATEGORIZE_REVIEW_REQUIRED' && onReviewRequired) {
          // The company or the rule asks for a review the page did not know
          // of yet (a setting changed in another tab): nothing was booked,
          // so the review opens on the same proposal.
          setProcessingId(null)
          onReviewRequired()
          return { ok: false, journalEntryId: null }
        }
        if (
          result?.error?.code === 'TX_CATEGORIZE_SUGGEST_SI_MATCH' &&
          Array.isArray(result.error.details?.candidates)
        ) {
          // Prong B: invite the user to match the open supplier invoice
          // instead of booking a plain 2440 categorization that would later
          // create a duplicate when they hit "Markera som betald".
          setSiMatchSuggestion({
            transactionId: id,
            retry: () => runCategorize({ ...args, confirmNoMatch: true }),
            candidates: result.error.details.candidates,
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (
          result?.error?.code === 'TX_CATEGORIZE_SUGGEST_CI_MATCH' &&
          Array.isArray(result.error.details?.candidates)
        ) {
          // Prong B (customer side): invite the user to match the unpaid
          // customer invoice instead of booking a plain 1510 categorization
          // that would later create a duplicate.
          setCiMatchSuggestion({
            transactionId: id,
            retry: () => runCategorize({ ...args, confirmNoMatch: true }),
            candidates: result.error.details.candidates,
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (result?.error?.code === 'TX_CATEGORIZE_INVALID_ACCOUNT') {
          // The user picked a library template (or typed an account
          // override) whose account isn't in this company's kontoplan.
          // Mirror the ACCOUNTS_NOT_IN_CHART flow with a one-click
          // "Aktivera och bokför": pull the BAS name if known so the
          // toast carries real context.
          // Validate the BAS account number is a plain 4-digit string before
          // embedding it in any fetch URL/body: the value comes from the
          // server error envelope but defense-in-depth.
          const rawAccountNumber: unknown = result.error.details?.accountNumber
          const accountNumber: string | undefined =
            typeof rawAccountNumber === 'string' && /^\d{4}$/.test(rawAccountNumber)
              ? rawAccountNumber
              : undefined
          let displayName = accountNumber ?? ''
          if (accountNumber) {
            try {
              const lookupRes = await fetch(`/api/bookkeeping/accounts/bas-lookup?numbers=${encodeURIComponent(accountNumber)}`)
              if (lookupRes.ok) {
                const lookup = await lookupRes.json() as { data?: Array<{ account_number: string; account_name: string | null; known?: boolean }> }
                const hit = lookup.data?.find((r) => r.account_number === accountNumber)
                if (hit?.account_name) displayName = `${accountNumber} - ${hit.account_name}`
              }
            } catch { /* fall through to the plain number */ }
          }
          let invalidAccountActivateInFlight = false
          toast({
            title: 'Kontot finns inte i din kontoplan',
            description: accountNumber
              ? `Kontot ${displayName} är inte aktiverat.`
              : 'Kontot är inte aktiverat.',
            variant: 'destructive',
            action: accountNumber ? (
              <ToastAction altText="Aktivera och bokför" onClick={async () => {
                if (invalidAccountActivateInFlight) return
                invalidAccountActivateInFlight = true
                try {
                  const activateRes = await fetch('/api/bookkeeping/accounts/activate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ account_numbers: [accountNumber] }),
                  })
                  if (!activateRes.ok) {
                    const errBody = await activateRes.json().catch(() => null)
                    toast({
                      title: 'Kunde inte aktivera kontot',
                      description: getErrorMessage(errBody, { statusCode: activateRes.status }),
                      variant: 'destructive',
                    })
                    return
                  }
                  void invalidateReferenceData('ref:accounts')
                  const activateBody = await activateRes.json()
                  if (Array.isArray(activateBody.unknown) && activateBody.unknown.length > 0) {
                    toast({
                      title: 'Kontot finns inte i BAS-planen',
                      description: `Lägg till ${accountNumber} manuellt i Kontoplan.`,
                      variant: 'destructive',
                    })
                    return
                  }
                  await runCategorize(args)
                } finally {
                  invalidAccountActivateInFlight = false
                }
              }}>
                Aktivera och bokför
              </ToastAction>
            ) : undefined,
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (result?.error?.code === 'ACCOUNTS_NOT_IN_CHART') {
          // The mapped template/category references one or more accounts
          // that aren't active in this company's kontoplan. Without an
          // inline action the user has to navigate to settings, activate
          // each account, and come back: surface a one-click "Aktivera
          // och bokför" instead.
          const accountNumbers: string[] =
            (Array.isArray(result.error.account_numbers) && result.error.account_numbers) ||
            (Array.isArray(result.error.details?.account_numbers) && result.error.details.account_numbers) ||
            []
          // Synchronous in-flight flag per toast closure: a double-click
          // would otherwise fire two activate+categorize pairs, where the
          // second categorize races the first's verifikation insert.
          let activateInFlight = false
          toast({
            title: 'Kontot finns inte i din kontoplan',
            description: `Mallen behöver att de här kontona aktiveras: ${accountNumbers.join(', ')}.`,
            variant: 'destructive',
            action: accountNumbers.length > 0 ? (
              <ToastAction altText="Aktivera och bokför" onClick={async () => {
                if (activateInFlight) return
                activateInFlight = true
                try {
                  const activateRes = await fetch('/api/bookkeeping/accounts/activate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ account_numbers: accountNumbers }),
                  })
                  if (!activateRes.ok) {
                    const errBody = await activateRes.json().catch(() => null)
                    toast({
                      title: 'Kunde inte aktivera konton',
                      description: getErrorMessage(errBody, { statusCode: activateRes.status }),
                      variant: 'destructive',
                    })
                    return
                  }
                  void invalidateReferenceData('ref:accounts')
                  const activateBody = await activateRes.json()
                  // unknown[] = numbers not in BAS reference at all. Those
                  // cannot be auto-created; tell the user to add them manually.
                  if (Array.isArray(activateBody.unknown) && activateBody.unknown.length > 0) {
                    toast({
                      title: 'Kunde inte hitta alla konton',
                      description: `Lägg till ${activateBody.unknown.join(', ')} manuellt i Kontoplan.`,
                      variant: 'destructive',
                    })
                    return
                  }
                  await runCategorize(args)
                } finally {
                  activateInFlight = false
                }
              }}>
                Aktivera och bokför
              </ToastAction>
            ) : undefined,
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (
          result?.error?.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' &&
          result.error.details?.candidate
        ) {
          // Booking-time duplicate guard fired. Don't dead-end on a toast that
          // merely says "book anyway" with no way to do so: open a dialog with
          // the already-booked sibling and let the user confirm. "Bokför ändå"
          // re-runs with force bound to this candidate (server re-detects it).
          const candidate = result.error.details.candidate as BookedDuplicateCandidate
          const retry = () =>
            runCategorize({
              ...args,
              force: true,
              expectedDuplicateJournalEntryId: candidate.journal_entry_id,
            })
          if (silent) {
            // A batch row: park it. One modal slot cannot answer N parallel
            // questions, and the rows that lost the race were counted as
            // failures with no explanation (#2488). handleBatchCategorize asks
            // once, with every candidate listed, after the pool settles.
            batchDuplicatesRef.current.push({ transactionId: id, candidate, retry })
            setProcessingId(null)
            return { ok: false, journalEntryId: null, deferredDuplicate: true }
          }
          setDuplicateWarning({ transactionId: id, retry, candidate })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (
          result?.error?.code === 'TX_CATEGORIZE_VAT_PERIOD_FILED' &&
          Array.isArray(result.error.details?.warnings) &&
          result.error.details.warnings.length > 0
        ) {
          // Nothing was booked. The dialog shows the warning (the period and
          // its filing date); "Bokför ändå" sends the same booking again with
          // the confirmation, and the server asks its question once more.
          const warnings = result.error.details.warnings as VoucherWarning[]
          const retry = () => runCategorize({ ...args, confirmFiledVatPeriod: true })
          if (silent) {
            // A batch row: park it, and handleBatchCategorize asks once for
            // every held row after the pool settles.
            batchFiledVatRef.current.push({ transactionId: id, warning: warnings[0], retry })
            setProcessingId(null)
            return { ok: false, journalEntryId: null, heldForFiledVat: true }
          }
          setProcessingId(null)
          if (!(await askBookingQuestion(warnings))) return { ok: false, journalEntryId: null }
          return retry()
        }
        const voucherWarnings = silent ? null : voucherWarningsOfRefusal(result)
        if (voucherWarnings) {
          // Nothing was booked. "Bokför ändå" sends the same booking with the
          // codes shown, and the server asks again.
          setProcessingId(null)
          if (!(await askBookingQuestion(voucherWarnings))) return { ok: false, journalEntryId: null }
          return runCategorize({ ...args, acknowledgedWarnings: voucherWarnings.map((w) => w.code) })
        }
        if (
          !silent &&
          result?.error?.code === 'TX_CATEGORIZE_REVERSE_CHARGE_SELLER_VAT' &&
          result.error.details?.reason === 'not_confirmed'
        ) {
          // crm#1765: the underlag shows the seller's VAT. Foreign VAT charged
          // in error still books as reverse charge, on the whole amount paid,
          // once the person says that is what it is; a Swedish seller's VAT
          // (reason seller_vat_swedish) keeps the plain refusal below. A
          // Swedish VAT number beside an address abroad (address_country)
          // asks whether the seller is established in Sweden for the sale.
          const addressCountry = result.error.details?.address_country
          const abroad = typeof addressCountry === 'string' && addressCountry !== ''
          const confirmLabel = abroad ? t('rc_seller_vat_se_abroad_confirm_action') : t('rc_seller_vat_confirm_action')
          toast({
            title: t('rc_seller_vat_title'),
            description: abroad
              ? t('rc_seller_vat_se_abroad_description', { country: getCountryName(addressCountry, errorLocale) })
              : t('rc_seller_vat_description'),
            action: (
              <ToastAction altText={confirmLabel} onClick={() => void runCategorize({ ...args, confirmForeignSellerVat: true })}>
                {confirmLabel}
              </ToastAction>
            ),
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (result?.error?.code === 'TX_CATEGORIZE_PRIVATE_PERIOD_LOCKED') {
          // Issue #1661: a private marking is a real booking (eget uttag /
          // insättning), so a locked period refuses it. The row being cleared
          // is usually no affärshändelse at all: offer Ignorera (no verifikat,
          // allowed in a locked period) on the toast. Interactive escalation,
          // so it shows for batch rows too: it is the only way forward.
          const lockedTx = transactions.find((t) => t.id === id)
          toast({
            title: t('private_locked_title'),
            description: getErrorMessage(result, { context: 'transaction', statusCode: response.status }),
            variant: 'destructive',
            action: lockedTx ? (
              <ToastAction
                altText={t('private_locked_ignore_action')}
                onClick={() => void handleIgnoreTransaction(lockedTx)}
              >
                {t('private_locked_ignore_action')}
              </ToastAction>
            ) : undefined,
          })
          setProcessingId(null)
          return { ok: false, journalEntryId: null }
        }
        if (!silent) {
          toast({
            title: 'Kategorisering misslyckades',
            description: getErrorMessage(result, { context: 'transaction', statusCode: response.status }),
            variant: 'destructive',
          })
        }
        setProcessingId(null)
        // The batch toast names why its failed rows were refused (for #206):
        // a silent row has no toast of its own to say it.
        return {
          ok: false,
          journalEntryId: null,
          failureReason: getErrorMessage(result, { context: 'transaction', statusCode: response.status, locale: errorLocale }),
        }
      }

      finishBooking({
        id,
        isBusiness,
        category: result.category,
        journalEntryId: result.journal_entry_id,
        journalEntryCreated: result.journal_entry_created,
        journalEntryError: result.journal_entry_error,
        silent,
        narration,
        warnings: result.warnings,
      })
      if (silent && result.warnings?.length) batchUncheckedRef.current += 1

      return { ok: true, journalEntryId: result.journal_entry_id || null }
    } catch {
      if (!silent) {
        toast({ title: t('booking_failed_title'), description: t('booking_failed_description'), variant: 'destructive' })
      }
      setProcessingId(null)
      return { ok: false, journalEntryId: null, failureReason: t('booking_failed_description') }
    }
  }

  async function handleMatchSuggestedInvoice(transactionId: string, invoiceId: string) {
    setCiMatchProcessing(true)
    try {
      const response = await fetch(`/api/transactions/${transactionId}/match-invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice_id: invoiceId }),
      })
      const result = await response.json()
      if (!response.ok) {
        toast({
          title: 'Matchningen misslyckades',
          description: getErrorMessage(result, { context: 'transaction', statusCode: response.status }),
          variant: 'destructive',
        })
        setCiMatchProcessing(false)
        return
      }

      toast(outcomeToast({ title: t('customer_invoice_matched_title'), description: t('customer_invoice_matched_description') }, result.warnings, errorLocale))
      setCiMatchSuggestion(null)
      setExitingIds((prev) => new Set(prev).add(transactionId))
      setTimeout(() => {
        setTransactions((prev) =>
          prev.map((t) =>
            t.id === transactionId
              ? {
                  ...t,
                  invoice_id: invoiceId,
                  is_business: true,
                  journal_entry_id: result.journal_entry_id ?? t.journal_entry_id,
                }
              : t
          )
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          next.delete(transactionId)
          return next
        })
      }, 350)
    } catch {
      toast({ title: t('match_failed_title'), description: t('match_failed_description_retry'), variant: 'destructive' })
    } finally {
      setCiMatchProcessing(false)
    }
  }

  // The suggestion dialog booked the match (SupplierInvoiceMatchSuggestionDialog): the row leaves the list.
  function handleSuggestedSupplierInvoiceMatched(transactionId: string, supplierInvoiceId: string, journalEntryId: string | null) {
    setSiMatchSuggestion(null)
    setExitingIds((prev) => new Set(prev).add(transactionId))
    setTimeout(() => {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === transactionId
            ? {
                ...t,
                supplier_invoice_id: supplierInvoiceId,
                is_business: true,
                journal_entry_id: journalEntryId ?? t.journal_entry_id,
              }
            : t
        )
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(transactionId)
        return next
      })
    }, 350)
  }

  async function handleIgnoreTransaction(tx: TransactionWithInvoice) {
    // Mirrors BankReconciliationView's ignore flow: Ignorera is fully
    // reversible, but the row vanishes immediately: confirmation before the
    // write plus an Ångra toast gives two recovery affordances. Alla →
    // Ignorerade on this page (Återställ per row) is the standing third, and
    // the account's Ignorerade band under Konton a fourth (crm#1612).
    const ok = await confirm({
      title: 'Ignorera transaktionen?',
      description: `${tx.description}, ${formatCurrency(tx.amount, tx.currency)} (${formatDate(tx.date)}) försvinner från listan utan att bokföras. Använd bara för poster som inte är affärshändelser, t.ex. dubbletter eller överföringar mellan egna konton. Riktiga köp och betalningar ska bokföras. Du kan återställa den när som helst under Alla → Ignorerade.`,
      confirmLabel: 'Ignorera',
      cancelLabel: 'Avbryt',
      variant: 'warning',
    })
    if (!ok) return

    setTemplatePickerOpen(false)
    try {
      const res = await fetch(`/api/transactions/${tx.id}/ignore`, { method: 'POST' })
      const result = await res.json()
      if (!res.ok || result.error) {
        toast({
          title: 'Kunde inte ignorera transaktionen',
          description: result.error ? getErrorMessage(result, { locale: errorLocale }) : undefined,
          variant: 'destructive',
        })
        return
      }
      // An ignored row leaves the balance including unbooked rows.
      refreshListedBalances()
      setExitingIds((prev) => new Set(prev).add(tx.id))
      setTimeout(() => {
        setTransactions((prev) =>
          prev.map((t) => (t.id === tx.id ? { ...t, is_ignored: true } : t))
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          next.delete(tx.id)
          return next
        })
      }, 350)
      toast({
        title: 'Transaktionen ignorerad',
        description: `${tx.description}, ${formatCurrency(tx.amount, tx.currency)}`,
        action: (
          <ToastAction altText="Ångra ignorera" onClick={() => void handleUnignoreTransaction(tx.id)}>
            Ångra
          </ToastAction>
        ),
      })
    } catch {
      toast({ title: 'Kunde inte ignorera transaktionen', variant: 'destructive' })
    }
  }

  async function handleUnignoreTransaction(transactionId: string) {
    try {
      const res = await fetch(`/api/transactions/${transactionId}/ignore`, { method: 'DELETE' })
      const result = await res.json()
      if (!res.ok || result.error) {
        toast({ title: 'Kunde inte återställa transaktionen', variant: 'destructive' })
        return
      }
      setTransactions((prev) =>
        prev.map((t) => (t.id === transactionId ? { ...t, is_ignored: false } : t))
      )
      // A restored row counts in the balance including unbooked rows again.
      refreshListedBalances()
      // The matcher proposed a verifikat for the restored row: read the rows again to show it.
      if (result.proposed_journal_entry_id) void fetchTransactions(false, false, true)
    } catch {
      toast({ title: 'Kunde inte återställa transaktionen', variant: 'destructive' })
    }
  }

  async function handleConfirmInvoiceMatch(opts?: ConfirmOpts) {
    if (!selectedTransaction) return
    const isSupplier = !!selectedTransaction.potential_supplier_invoice
    const isCustomer = !!selectedTransaction.potential_invoice
    if (!isSupplier && !isCustomer) return

    setIsConfirmingMatch(true)

    try {
      const url = isSupplier
        ? `/api/transactions/${selectedTransaction.id}/match-supplier-invoice`
        : `/api/transactions/${selectedTransaction.id}/match-invoice`
      const body = isSupplier
        ? invoiceMatchBody('supplier', selectedTransaction.potential_supplier_invoice!.id, opts)
        : invoiceMatchBody('customer', selectedTransaction.potential_invoice!.id, opts)

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const result = await response.json()
      if (!response.ok) {
        // A booked row is not a failure to toast: the dialog says which
        // verifikat books it, and how the row opens again.
        const refusal = (result as { error?: { code?: unknown; details?: { journal_entry_id?: unknown; voucher?: unknown; storno_allowed?: unknown; row_released?: unknown } } })?.error
        if (refusal?.code === (isSupplier ? 'MATCH_SI_TX_ALREADY_BOOKED' : 'MATCH_INVOICE_TX_ALREADY_BOOKED')) {
          setMatchAlreadyBooked({
            transactionId: selectedTransaction.id,
            journalEntryId: typeof refusal.details?.journal_entry_id === 'string' ? refusal.details.journal_entry_id : null,
            voucher: typeof refusal.details?.voucher === 'string' ? refusal.details.voucher : null,
            stornoAllowed: refusal.details?.storno_allowed === true,
            message: getErrorMessage(result, { locale: errorLocale }),
          })
          setIsConfirmingMatch(false)
          return
        }
        // The bank names another payment on the row: the dialog asks, and
        // "Matcha ändå" sends the same choice again with the answer.
        const otherPayment = readOtherPayment(result, (answer) => getErrorMessage(answer, { locale: errorLocale }))
        const askedAbout = selectedTransaction.potential_supplier_invoice?.id
        if (otherPayment && askedAbout) {
          const { force, expected_journal_entry_id, storno_existing } = opts ?? {}
          setMatchOtherPayment({
            ...otherPayment,
            transactionId: selectedTransaction.id,
            supplierInvoiceId: askedAbout,
            choice: { force, expected_journal_entry_id, storno_existing },
          })
          setIsConfirmingMatch(false)
          return
        }
        // Another booking took the row after the storno: the offer to reverse
        // named the old verifikat, so it goes; the next try names the new one.
        if (refusal?.code === 'MATCH_SI_ROW_TAKEN_AFTER_STORNO') setMatchAlreadyBooked(null)
        // The row's categorization was reversed and the payment did not book:
        // the row is unbooked now, so the dialog's own button matches it.
        if (refusal?.code === 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO' && refusal.details?.row_released !== false) {
          setMatchAlreadyBooked(null)
          const unbooked = <T extends { id: string }>(t: T): T =>
            t.id === selectedTransaction.id ? { ...t, journal_entry_id: null, is_business: null } : t
          setTransactions((prev) => prev.map(unbooked))
          setSelectedTransaction((prev) => (prev ? unbooked(prev) : prev))
        }
        // A registration the match booked first stands, and what it left undone is said here too.
        toast(outcomeToast({
          title: isSupplier ? 'Matchningen mot leverantörsfakturan misslyckades' : 'Matchningen mot fakturan misslyckades',
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        }, result.warnings, errorLocale))
        setIsConfirmingMatch(false)
        return
      }

      const label = isSupplier
        ? `Leverantörsfaktura ${supplierInvoiceReference(
            selectedTransaction.potential_supplier_invoice!.supplier_invoice_number,
            selectedTransaction.potential_supplier_invoice!.arrival_number,
          )} markerad som betald`
        : `Faktura ${invoiceNumberOf(selectedTransaction.potential_invoice!) ?? ''} markerad som betald`
      toast(outcomeToast({ title: isSupplier ? 'Leverantörsfaktura matchad' : 'Faktura matchad', description: label }, result.warnings, errorLocale))
      setMatchDialogOpen(false)
      setMatchAlreadyBooked(null)
      setMatchOtherPayment(null)

      // Mark as exiting for animation
      setExitingIds((prev) => new Set(prev).add(selectedTransaction.id))
      setTimeout(() => {
        setTransactions((prev) =>
          prev.map((t) =>
            t.id === selectedTransaction.id
              ? isSupplier
                ? {
                    ...t,
                    supplier_invoice_id: selectedTransaction.potential_supplier_invoice?.id || null,
                    potential_supplier_invoice: undefined,
                    is_business: true,
                    journal_entry_id: result.journal_entry_id,
                  }
                : {
                    ...t,
                    invoice_id: selectedTransaction.potential_invoice?.id || null,
                    potential_invoice_id: null,
                    potential_invoice: undefined,
                    is_business: true,
                    category: (result.category ?? t.category) as TransactionCategory,
                    journal_entry_id: result.journal_entry_id,
                  }
              : t
          )
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          next.delete(selectedTransaction.id)
          return next
        })
        setSelectedTransaction(null)
        setIsConfirmingMatch(false)
      }, 350)
    } catch {
      toast({ title: t('match_failed_title'), description: t('match_failed_transaction'), variant: 'destructive' })
      setIsConfirmingMatch(false)
    }
  }

  async function handleConfirmExpensePayoutMatch() {
    const person = selectedTransaction?.potential_expense_payout
    if (!selectedTransaction || !person) return
    setIsConfirmingMatch(true)
    try {
      await bookExpensePayout(selectedTransaction.id, { ids: person.claim_ids, personKey: person.key, name: person.claimant_name })
    } finally {
      setIsConfirmingMatch(false)
    }
  }

  // The transfer booked as the repayment of these claims. `seen` is the
  // verifikat the person has answered is another payment (Bokför ändå).
  async function bookExpensePayout(
    transactionId: string,
    claims: { ids: string[]; personKey: string; name?: string },
    seen?: BookedDuplicateCandidate,
  ) {
    try {
      const response = await fetch(`/api/transactions/${transactionId}/match-expense-payout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claim_ids: claims.ids,
          ...(seen ? { force: true, expected_duplicate_journal_entry_id: seen.journal_entry_id } : {}),
        }),
      })
      const result = await response.json()
      const duplicate = bookedDuplicateOf(result)
      if (duplicate) {
        askExpensePayoutDuplicate(transactionId, claims, duplicate)
        return
      }
      if (!response.ok) {
        toast({
          title: t('expense_payout_match_failed_title'),
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        })
        return
      }

      toast(outcomeToast({
        title: t('expense_payout_matched_title'),
        description: claims.name ? t('expense_payout_matched_description', { name: claims.name }) : undefined,
      }, result.warnings, errorLocale))
      setExpensePayoutDialogOpen(false)
      applyExpensePayoutBooked(transactionId, result.journal_entry_id, claims.personKey)
    } catch (error) {
      toast({
        title: t('expense_payout_match_failed_title'),
        description: getErrorMessage(error, { context: 'transaction' }),
        variant: 'destructive',
      })
    }
  }

  // A verifikat already seems to book the transfer: the question replaces the
  // dialog the payout was booked from.
  function askExpensePayoutDuplicate(
    transactionId: string,
    claims: { ids: string[]; personKey: string; name?: string },
    candidate: BookedDuplicateCandidate,
  ) {
    setExpensePayoutDialogOpen(false)
    setMatchExpenseTx(null)
    setDuplicateWarning({
      transactionId,
      candidate,
      claims: { kind: 'expense', ids: claims.ids, personKey: claims.personKey },
      retry: () => bookExpensePayout(transactionId, claims, candidate),
    })
  }

  // After a transfer booked one person's utlägg (one-click or via the
  // picker): the row leaves the inbox and every other row that suggested the
  // same person drops its suggestion, since that person is now paid.
  function applyExpensePayoutBooked(transactionId: string, journalEntryId: string, personKey: string) {
    setExitingIds((prev) => new Set(prev).add(transactionId))
    setTimeout(() => {
      setTransactions((prev) =>
        prev.map((tx) => {
          if (tx.id === transactionId) {
            return {
              ...tx,
              potential_expense_payout: undefined,
              is_business: true,
              category: 'expense_other' as TransactionCategory,
              journal_entry_id: journalEntryId,
            }
          }
          if (tx.potential_expense_payout?.key === personKey) {
            return { ...tx, potential_expense_payout: undefined }
          }
          return tx
        }),
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(transactionId)
        return next
      })
      setSelectedTransaction(null)
    }, 350)
  }

  function handleExpenseClaimsPicked(transactionId: string, journalEntryId: string, personKey: string, warnings?: AnswerWarning[]) {
    const person = matchExpenseTx?.potential_expense_payout
    toast(outcomeToast({
      title: t('expense_payout_matched_title'),
      description: person
        ? t('expense_payout_matched_description', { name: person.claimant_name })
        : undefined,
    }, warnings, errorLocale))
    setMatchExpenseTx(null)
    applyExpensePayoutBooked(transactionId, journalEntryId, personKey)
  }

  async function handleConfirmRotRutPayoutMatch() {
    const requests = selectedTransaction?.potential_rot_rut_payout?.requests ?? []
    if (!selectedTransaction || requests.length === 0) return
    setIsConfirmingMatch(true)
    try {
      await bookRotRutPayout(selectedTransaction.id, requests)
    } finally {
      setIsConfirmingMatch(false)
    }
  }

  // The bank row booked as Skatteverket's payout of these begäran. `seen` is
  // the verifikat the person has answered is another payment (Bokför ändå).
  async function bookRotRutPayout(
    transactionId: string,
    requests: PotentialRotRutPayoutRequest[],
    seen?: BookedDuplicateCandidate,
  ) {
    const ids = requests.map((request) => request.id)
    try {
      // One begäran or a bundle Skatteverket paid together: the route books
      // one voucher either way and takes the ids as request_ids.
      const response = await fetch(`/api/transactions/${transactionId}/match-rot-rut-payout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_ids: ids,
          ...(seen ? { force: true, expected_duplicate_journal_entry_id: seen.journal_entry_id } : {}),
        }),
      })
      const result = await response.json()
      const duplicate = bookedDuplicateOf(result)
      if (duplicate) {
        // The question replaces the dialog the payout was booked from.
        setRotRutMatchDialogOpen(false)
        setDuplicateWarning({
          transactionId,
          candidate: duplicate,
          claims: { kind: 'rot_rut', ids },
          retry: () => bookRotRutPayout(transactionId, requests, duplicate),
        })
        return
      }
      if (!response.ok) {
        toast({
          title: t('rot_rut_payout_match_failed_title'),
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        })
        return
      }

      toast(outcomeToast({
        title: t('rot_rut_payout_matched_title'),
        description:
          requests.length === 1
            ? t('rot_rut_payout_matched_description', { name: requests[0].name })
            : t('rot_rut_payout_matched_set_description', {
                count: requests.length,
                names: requests.map((request) => request.name).join(', '),
              }),
      }, result.warnings, errorLocale))
      setRotRutMatchDialogOpen(false)

      setExitingIds((prev) => new Set(prev).add(transactionId))
      setTimeout(() => {
        setTransactions((prev) =>
          prev.map((tx) =>
            tx.id === transactionId
              ? {
                  ...tx,
                  potential_rot_rut_payout_request_id: null,
                  potential_rot_rut_payout: undefined,
                  is_business: true,
                  category: 'income_other' as TransactionCategory,
                  journal_entry_id: result.journal_entry_id,
                }
              : tx,
          ),
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          next.delete(transactionId)
          return next
        })
        setSelectedTransaction(null)
      }, 350)
    } catch {
      toast({ title: t('match_failed_title'), description: t('match_failed_transaction'), variant: 'destructive' })
    }
  }

  // Begäran a verifikat has paid: no row suggests one of them any more.
  function dropRotRutSuggestions(requestIds: string[]) {
    setTransactions((prev) =>
      prev.map((tx) =>
        tx.potential_rot_rut_payout?.requests.some((request) => requestIds.includes(request.id))
          ? { ...tx, potential_rot_rut_payout_request_id: null, potential_rot_rut_payout: undefined }
          : tx,
      ),
    )
  }

  async function handleLinkToExistingVoucher(journalEntryId: string) {
    if (!selectedTransaction) return
    const invoiceId = selectedTransaction.potential_invoice?.id ?? null
    setIsConfirmingMatch(true)
    try {
      const response = await fetch(
        `/api/transactions/${selectedTransaction.id}/link-journal-entry`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            journal_entry_id: journalEntryId,
            ...(invoiceId ? { invoice_id: invoiceId } : {}),
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        toast({
          title: 'Kunde inte koppla till befintligt verifikat',
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        })
        setIsConfirmingMatch(false)
        return
      }

      const voucherLabel = (result as { voucher_label?: string }).voucher_label ?? ''
      toast({
        title: 'Bankhändelsen kopplad',
        description: voucherLabel
          ? `Kopplad till verifikat ${voucherLabel}. Inget nytt har bokförts.`
          : 'Inget nytt har bokförts.',
      })
      setMatchDialogOpen(false)

      // Animate out + update local state, same pattern as handleConfirmInvoiceMatch.
      setExitingIds((prev) => new Set(prev).add(selectedTransaction.id))
      setTimeout(() => {
        setTransactions((prev) =>
          prev.map((t) =>
            t.id === selectedTransaction.id
              ? {
                  ...t,
                  invoice_id: invoiceId,
                  potential_invoice_id: null,
                  potential_invoice: undefined,
                  is_business: true,
                  journal_entry_id: journalEntryId,
                }
              : t,
          ),
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          next.delete(selectedTransaction.id)
          return next
        })
        setSelectedTransaction(null)
        setIsConfirmingMatch(false)
      }, 350)
    } catch {
      toast({
        title: 'Koppling misslyckades',
        description: t('voucher_link_failed_description'),
        variant: 'destructive',
      })
      setIsConfirmingMatch(false)
    }
  }

  function openMatchVoucherDialog(transaction: TransactionWithInvoice) {
    setMatchVoucherTx(transaction)
  }

  // Called by MatchVoucherDialog after /api/reconciliation/bank/link succeeds.
  // The row is now booked (journal_entry_id set, is_business true) so the inbox
  // filter drops it: animate it out the same way as the invoice-link path.
  function handleVoucherLinked(transactionId: string, journalEntryId: string, voucherLabel: string) {
    toast({
      title: 'Bankhändelsen kopplad',
      description: voucherLabel
        ? `Kopplad till verifikat ${voucherLabel}. Inget nytt har bokförts.`
        : 'Inget nytt har bokförts.',
    })
    setMatchVoucherTx(null)
    setExitingIds((prev) => new Set(prev).add(transactionId))
    setTimeout(() => {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === transactionId
            ? { ...t, is_business: true, journal_entry_id: journalEntryId }
            : t,
        ),
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(transactionId)
        return next
      })
    }, 350)
  }

  // "Granska migrerad historik": confirm/reject persisted journal-entry match
  // suggestions through the server-side revalidating bulk endpoint. Stale
  // pairs come back as skipped, never as a failed batch: the toast reports
  // both numbers honestly and the refresh re-derives the list from DB truth.
  // Chunked at the schema's 500-id cap (same as BankReconciliationView's
  // apply): a migrator's review list can exceed it, and one unchunked POST
  // would 400 with zero progress on exactly the flagship bulk action.
  const SUGGESTION_CHUNK_SIZE = 500

  const confirmSuggestions = useCallback(
    async (transactionIds: string[]) => {
      let confirmed = 0
      let skipped = 0
      try {
        for (let i = 0; i < transactionIds.length; i += SUGGESTION_CHUNK_SIZE) {
          const chunk = transactionIds.slice(i, i + SUGGESTION_CHUNK_SIZE)
          const response = await fetch('/api/reconciliation/bank/confirm-suggestions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transaction_ids: chunk, action: 'confirm' }),
          })
          const payload = await response.json()
          if (!response.ok) {
            // Report the partial progress alongside the failure: chunks that
            // already committed stay committed.
            toast({
              title: t('review_confirm_failed'),
              description: getErrorMessage(payload, { context: 'transaction' }),
              variant: 'destructive',
            })
            return
          }
          confirmed += (payload.data?.confirmed ?? []).length
          skipped += (payload.data?.skipped ?? []).length
          // The server stopped part-way at a company switch in another tab:
          // the rows it did not reach were not linked and the next chunk is
          // not sent. The tab guard checks which company is active and
          // raises its dialog.
          if (payload.data?.stopped === ACTIVE_COMPANY_CHANGED) {
            noteActiveCompanyChanged(payload.data.stopped)
            toast({
              title: t('review_confirm_failed'),
              description: getErrorMessage({ error: { code: ACTIVE_COMPANY_CHANGED } }, { context: 'transaction' }),
              variant: 'destructive',
            })
            return
          }
        }
        toast({
          title: t('review_confirm_done_title', { count: confirmed }),
          description:
            skipped > 0
              ? t('review_confirm_done_skipped', { count: skipped })
              : t('review_confirm_done_description'),
        })
      } catch (error) {
        toast({
          title: t('review_confirm_failed'),
          description: getErrorMessage(error, { context: 'transaction' }),
          variant: 'destructive',
        })
      } finally {
        await refreshTransactions()
      }
    },
    [refreshTransactions, t, toast],
  )

  const rejectSuggestions = useCallback(
    async (transactionIds: string[]) => {
      try {
        for (let i = 0; i < transactionIds.length; i += SUGGESTION_CHUNK_SIZE) {
          const chunk = transactionIds.slice(i, i + SUGGESTION_CHUNK_SIZE)
          const response = await fetch('/api/reconciliation/bank/confirm-suggestions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transaction_ids: chunk, action: 'reject' }),
          })
          if (!response.ok) {
            const payload = await response.json()
            toast({
              title: t('review_reject_failed'),
              description: getErrorMessage(payload, { context: 'transaction' }),
              variant: 'destructive',
            })
            return
          }
        }
      } catch (error) {
        toast({
          title: t('review_reject_failed'),
          description: getErrorMessage(error, { context: 'transaction' }),
          variant: 'destructive',
        })
      } finally {
        await refreshTransactions()
      }
    },
    [refreshTransactions, t, toast],
  )

  // "Kör matchning igen": full per-account sweep over all history. New >= 0.9
  // matches auto-link; the review band lands back here as fresh suggestions.
  const rerunMatching = useCallback(async () => {
    setRerunningMatch(true)
    try {
      const response = await fetch('/api/reconciliation/bank/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all_accounts: true }),
      })
      const payload = await response.json()
      if (!response.ok) {
        toast({
          title: t('review_rerun_failed'),
          description: getErrorMessage(payload, { context: 'transaction' }),
          variant: 'destructive',
        })
        return
      }
      toast({
        title: t('review_rerun_done_title'),
        description: t('review_rerun_done_description', {
          applied: payload.data?.applied ?? 0,
          suggested: payload.data?.suggested ?? 0,
        }),
      })
    } catch (error) {
      toast({
        title: t('review_rerun_failed'),
        description: getErrorMessage(error, { context: 'transaction' }),
        variant: 'destructive',
      })
    } finally {
      setRerunningMatch(false)
      await refreshTransactions()
    }
  }, [refreshTransactions, t, toast])

  // A bank account that books on another 19xx ledger account than the books
  // say (crm#1066): one sentence with the button that changes it, or null.
  // Read after the first render; applying it relinks, so the list is refetched.
  const ledgerSuggestionNotice = useBankLedgerSuggestionNotice({ onApplied: refreshTransactions })

  // Bank rows from before the SIE import's last verifikat that the previous
  // system already booked (crm#1954): one sentence, and the confirm that sets
  // the ignore flag on them. The marked rows fold out like an ignored row.
  const handlePreviousSystemMarked = useCallback((ids: string[]) => {
    const marked = new Set(ids)
    setExitingIds((prev) => new Set([...prev, ...marked]))
    setTimeout(() => {
      setTransactions((prev) => prev.map((t) => (marked.has(t.id) ? { ...t, is_ignored: true } : t)))
      setExitingIds((prev) => new Set([...prev].filter((id) => !marked.has(id))))
    }, 350)
  }, [])
  const showIgnoredRows = useCallback(() => {
    setHistoryFilter('ignored')
    setMode('history')
  }, [])
  // The line is about the bank account the page is narrowed to, or names the accounts when none is.
  const previousSystemAccountId = effectiveSourceFilter.startsWith('acct:') ? effectiveSourceFilter.slice(5) : null
  // Every account, disabled ones too: the rows can sit on an account that is switched off.
  const { cashAccounts: allCashAccounts } = useCashAccounts()
  const previousSystemAccountNames = useMemo(
    () => Object.fromEntries(allCashAccounts.map((a) => [a.id, `${a.name || t('source_account_fallback')} ${a.ledger_account}`])),
    [allCashAccounts, t],
  )
  // A row moved to another bank account changes the per-account count, not the open-row count.
  const [previousSystemRefresh, setPreviousSystemRefresh] = useState(0)
  const previousSystemNotice = usePreviousSystemRowsNotice({
    cashAccountId: previousSystemAccountId,
    accountNames: previousSystemAccountNames,
    refreshKey: previousSystemRefresh,
    openRowCount: pendingRowCount,
    onMarked: handlePreviousSystemMarked,
    onShowIgnored: showIgnoredRows,
    onMatched: () => { void fetchTransactions(false, false, true) },
  })

  function handleSelectInvoiceFromPicker(invoice: Invoice & { customer?: Customer }) {
    if (!invoicePickerTransaction) return
    // Don't POST directly from the picker. Route through the confirm dialog
    // so the user sees the JE preview (Debet 1930 / Kredit 1510, or the cash
    // variant) before the booking is created. Same UX as the auto-suggested
    // path. Closes the picker and opens the match dialog with the picked
    // invoice attached as potential_invoice.
    const tx = invoicePickerTransaction
    setInvoicePickerOpen(false)
    setInvoicePickerTransaction(null)
    setSelectedTransaction({ ...tx, potential_invoice: invoice })
    setMatchDialogOpen(true)
  }

  function handleSelectRotRutPayoutFromPicker(requests: PotentialRotRutPayoutRequest[]) {
    if (!invoicePickerTransaction || requests.length === 0) return
    // Same handoff as the invoice pick: close the picker, hang the begäran
    // (one, or the bundle the user ticked) on the row and open the ROT/RUT
    // confirm dialog so the user sees the 19xx / 1513 entry before it is
    // booked. The dialog refuses a bundle whose sum is off the row.
    const tx = invoicePickerTransaction
    setInvoicePickerOpen(false)
    setInvoicePickerTransaction(null)
    setSelectedTransaction({ ...tx, potential_rot_rut_payout: { requests } })
    setRotRutMatchDialogOpen(true)
  }

  function handleSelectSupplierInvoiceFromPicker(invoice: SupplierInvoice & { supplier?: Supplier }) {
    if (!supplierInvoicePickerTransaction) return
    // Route through the confirm dialog so the supplier-side JE preview
    // (Debet 2440 / Kredit 1930, or kontant-variant) is shown before commit.
    const tx = supplierInvoicePickerTransaction
    setSupplierInvoicePickerOpen(false)
    setSupplierInvoicePickerTransaction(null)
    setSelectedTransaction({ ...tx, potential_supplier_invoice: invoice })
    setMatchDialogOpen(true)
  }

  // Several invoices ticked in either picker (PH 192): close it and open the
  // batch allocation with them, where the samlingsverifikat is confirmed.
  function handleSelectSeveralFromPicker(allocations: BatchAllocationPrefill[]) {
    const tx = invoicePickerTransaction ?? supplierInvoicePickerTransaction
    if (!tx || allocations.length === 0) return
    setInvoicePickerOpen(false)
    setInvoicePickerTransaction(null)
    setSupplierInvoicePickerOpen(false)
    setSupplierInvoicePickerTransaction(null)
    openSplitMatchDialog(tx, allocations)
  }

  // The row pays more than the one invoice in the match dialog: carry that
  // invoice into the batch allocation, where the other ones are added.
  function handleSplitFromMatchDialog() {
    const tx = selectedTransaction
    if (!tx) return
    const prefill: BatchAllocationPrefill[] = []
    if (tx.amount > 0 && tx.potential_invoice) {
      const invoice = tx.potential_invoice
      prefill.push({
        kind: 'customer_invoice',
        invoice_id: invoice.id,
        amount: roundOre(Number(invoice.remaining_amount ?? invoice.total)),
      })
    } else if (tx.amount < 0 && tx.potential_supplier_invoice) {
      const invoice = tx.potential_supplier_invoice
      prefill.push({
        kind: 'supplier_invoice',
        supplier_invoice_id: invoice.id,
        amount: roundOre(Number(invoice.remaining_amount ?? invoice.total)),
      })
    }
    setMatchDialogOpen(false)
    setMatchOtherPayment(null)
    openSplitMatchDialog(tx, prefill)
  }

  // The invoice in the match dialog is the wrong one: the picker, to search
  // for the right one or tick several.
  function handlePickAnotherFromMatchDialog() {
    const tx = selectedTransaction
    if (!tx) return
    setMatchDialogOpen(false)
    setMatchAlreadyBooked(null)
    setMatchOtherPayment(null)
    openInvoiceMatchPicker(tx)
  }

  // The row pays no registered invoice: the category picker, as from the
  // row's Kategori cell. The suggestion stays until it is dismissed.
  function handleBookWithoutMatch() {
    const tx = selectedTransaction
    if (!tx) return
    setMatchDialogOpen(false)
    setMatchAlreadyBooked(null)
    setMatchOtherPayment(null)
    openCategoryDialog(tx)
  }

  // The suggested supplier invoice is not what the row paid: clear it, and it
  // is not suggested for the row again. The row stays to be booked.
  async function handleDismissSupplierSuggestion() {
    const tx = selectedTransaction
    const supplierInvoiceId = tx?.potential_supplier_invoice_id
    if (!tx || !supplierInvoiceId) return
    setIsDismissingSuggestion(true)
    try {
      const response = await fetch(`/api/transactions/${tx.id}/dismiss-supplier-suggestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplier_invoice_id: supplierInvoiceId }),
      })
      const payload = await response.json()
      if (!response.ok) {
        toast({
          title: t('review_reject_failed'),
          description: getErrorMessage(payload, { context: 'transaction' }),
          variant: 'destructive',
        })
        return
      }
      // Att bokföra's cached read still offers the pair, with a one-press confirm.
      forgetToBookRows()
      setTransactions((prev) =>
        prev.map((row) =>
          row.id === tx.id && row.potential_supplier_invoice_id === supplierInvoiceId
            ? { ...row, potential_supplier_invoice_id: null, potential_supplier_invoice: undefined }
            : row,
        ),
      )
      setMatchDialogOpen(false)
      setMatchOtherPayment(null)
      if (payload.data?.cleared === false) {
        // Changed in another tab since the list was read: show what the row holds now.
        toast({ title: t('suggestion_dismiss_changed') })
        void refreshTransactions()
        return
      }
      toast({ title: t('suggestion_dismissed_title'), description: t('suggestion_dismissed_description') })
    } catch (error) {
      toast({
        title: t('review_reject_failed'),
        description: getErrorMessage(error, { context: 'transaction' }),
        variant: 'destructive',
      })
    } finally {
      setIsDismissingSuggestion(false)
    }
  }

  function openInvoiceMatchPicker(transaction: TransactionWithInvoice) {
    if (transaction.amount >= 0) {
      setInvoicePickerTransaction(transaction)
      setInvoicePickerOpen(true)
    } else {
      setSupplierInvoicePickerTransaction(transaction)
      setSupplierInvoicePickerOpen(true)
    }
  }

  function openSplitMatchDialog(transaction: TransactionWithInvoice, prefill?: BatchAllocationPrefill[]) {
    setSplitMatchTransaction(transaction)
    setSplitMatchPrefill(prefill ?? null)
    setSplitMatchOpen(true)
  }

  // Selected-tx derivation for bulk-book eligibility.
  // The action bar shows "Bokför tillsammans" only when ≥2 txs are selected,
  // share the same date, and same direction (all income or all expense):
  // matches the RPC's same-day + same-direction invariants so the user
  // doesn't submit a guaranteed-fail batch.
  const selectedTransactions = useMemo(
    () => transactions.filter((t) => selectedIds.has(t.id)),
    [transactions, selectedIds],
  )
  const bulkBookEligible = useMemo(() => bulkBookable(selectedTransactions), [selectedTransactions])

  // Opened from the decision inbox to book this account's rows per day
  // (lib/transactions/book-per-day.ts): the line over the list says how they
  // are booked, and its button selects the next day Bokför i klump takes, so
  // booking is one press away; once that day is booked it offers the next.
  // Only while the page shows that account's unbooked rows.
  const bookPerDay =
    mode === 'inbox' &&
    effectiveSourceFilter === urlSource &&
    isBookPerDayVisit(urlSource, searchParams.get(BOOK_PER_DAY_PARAM)) &&
    selectableInboxIds.length > 0
  const nextDay = useMemo(
    () =>
      bookPerDay
        ? (() => {
            const rows = inboxItems.flatMap((item) => (item.source === 'bank' && !exitingIds.has(item.data.id) ? [item.data] : []))
            // One set, one kind: a day's fees and payouts are never one samlingsverifikat. The kind is
            // the row's proposal as the chip and Bokför read it (rowProposalFor, the one resolver).
            const proposals = new Map(rows.map((row) => [row.id, rowProposalFor(row) ?? null]))
            const day = nextBookingDay(rows, (row) => proposals.get(row.id)?.template_id ?? null)
            // The button names what the set is booked as, as its rows' chips do ("Stripe-avgifter"): a
            // direction word read as Stripe's payouts where the rows were its fees.
            return day ? { ...day, kindName: proposals.get(day.ids[0] ?? '')?.name_sv ?? null } : null
          })()
        : null,
    // rowProposalFor follows the review's choices and the suggestions, which it reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bookPerDay, exitingIds, inboxItems, reviewChoices, templateSuggestions],
  )

  async function handleBulkBookSuccess() {
    // Animate every selected tx out of the inbox, then refetch and clear
    // the selection state. Mirrors the per-tx match success animation.
    const ids = Array.from(selectedIds)
    setExitingIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    await refreshTransactions()
    bankSelection.clear()
    askNearSuggestionsAgain()
    setTimeout(() => {
      setExitingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
    }, 350)
  }

  async function handleSplitMatchSuccess() {
    if (!splitMatchTransaction) return
    const txId = splitMatchTransaction.id
    // Mark the tx as exiting to trigger the same removal animation the
    // single-match flow uses, then drop it from the inbox once the refetch
    // confirms it's booked. Mirrors the pattern at the supplier-invoice
    // match success path below.
    setExitingIds((prev) => new Set(prev).add(txId))
    await refreshTransactions()
    setTimeout(() => {
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(txId)
        return next
      })
    }, 350)
  }

  async function handleCreateTransaction(data: CreateTransactionInput) {
    setIsCreating(true)
    try {
      // Create through the server route so the payload is validated server-side
      // (shared CreateTransactionSchema) and the DB CHECK applies: the browser
      // client must never be the only guard on a mutation.
      const response = await fetch('/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: data.date,
          description: data.description,
          amount: data.amount,
          currency: data.currency,
          category: data.category,
          notes: data.notes,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        toast({
          title: 'Kunde inte skapa transaktion',
          description: getErrorMessage(result, { context: 'transaction', statusCode: response.status }),
          variant: 'destructive',
        })
        return
      }
      toast({ title: 'Transaktion tillagd', description: `${data.description} har lagts till` })
      setTransactions([result.data, ...transactions])
      setIsDialogOpen(false)
    } catch {
      toast({ title: 'Kunde inte skapa transaktion', description: t('booking_failed_description'), variant: 'destructive' })
    } finally {
      setIsCreating(false)
    }
  }

  async function handleDeleteTransaction(id: string) {
    const transaction = transactions.find((t) => t.id === id)
    if (!transaction) return

    // The DELETE runs as the confirm's action: the dialog stays open with its
    // pending spinner until the operation settles (confirm-then-fetch used to
    // close the dialog synchronously and leave the fetch with no visible
    // state), then the row plays the same exit path as booking.
    await confirm({
      title: 'Ta bort transaktion',
      description: `Är du säker på att du vill ta bort "${transaction.description}"? Åtgärden kan inte ångras.`,
      confirmLabel: 'Ta bort',
      variant: 'destructive',
    }, async () => {
      try {
        // Row-level pending state while the DELETE runs (the card renders a
        // spinner for processingId): covers the exit window after the dialog
        // closes.
        setProcessingId(id)
        const response = await fetch(`/api/transactions/${id}`, { method: 'DELETE' })
        if (!response.ok) {
          const result = await response.json()
          setProcessingId((prev) => (prev === id ? null : prev))
          toast({
            title: 'Kunde inte ta bort',
            description: getErrorMessage(result, { context: 'transaction' }),
            variant: 'destructive',
          })
          return
        }
        // Same exit path as booking/ignore: the row animates out over the
        // 350ms window instead of vanishing with a hard jump, then the delayed
        // filter actually removes it.
        setExitingIds((prev) => new Set(prev).add(id))
        // Drop the row from the batch selection immediately: leaving it there
        // keeps the bulk bar counting (and acting on) a row that no longer
        // exists once the timer removes it.
        bankSelection.deselect([id])
        toast({ title: t('deleted_title'), description: t('deleted_description') })
        setTimeout(() => {
          setTransactions((prev) => prev.filter((t) => t.id !== id))
          setExitingIds((prev) => {
            const next = new Set(prev)
            next.delete(id)
            return next
          })
          setProcessingId((prev) => (prev === id ? null : prev))
        }, 350)
      } catch {
        setProcessingId((prev) => (prev === id ? null : prev))
        toast({
          title: 'Kunde inte ta bort',
          description: t('delete_failed_description'),
          variant: 'destructive',
        })
      }
    })
  }

  function openEditTitleDialog(transaction: TransactionWithInvoice) {
    setEditTitleTarget(transaction)
  }

  function openMoveAccountDialog(transaction: TransactionWithInvoice) {
    setMoveAccountTarget(transaction)
  }

  // Persist a cash-account move via PATCH. Returns true on success so the
  // dialog can close; refetches the list because the account chooser and the
  // per-account scoping key off cash_account_id.
  async function handleMoveCashAccount(accountNumber: string): Promise<boolean> {
    const target = moveAccountTarget
    if (!target) return false
    try {
      const response = await fetch(`/api/transactions/${target.id}/cash-account`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_number: accountNumber }),
      })
      const result = await response.json()
      if (!response.ok) {
        toast({
          title: t('move_account_failed'),
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        })
        return false
      }
      const moved = result.data as { cash_account_id: string }
      setTransactions((prev) =>
        prev.map((tx) =>
          tx.id === target.id ? { ...tx, cash_account_id: moved.cash_account_id } : tx,
        ),
      )
      toast({ title: t('move_account_saved') })
      setPreviousSystemRefresh((n) => n + 1)
      void refreshTransactions()
      return true
    } catch {
      toast({ title: t('move_account_failed'), variant: 'destructive' })
      return false
    }
  }

  // Persist a new title via PATCH. Returns true on success so the dialog can
  // close; updates the local list optimistically (description + edited tag).
  async function handleSaveTitle(description: string): Promise<boolean> {
    const target = editTitleTarget
    if (!target) return false
    try {
      const response = await fetch(`/api/transactions/${target.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description }),
      })
      const result = await response.json()
      if (!response.ok) {
        toast({
          title: t('edit_title_failed'),
          description: getErrorMessage(result, { context: 'transaction' }),
          variant: 'destructive',
        })
        return false
      }
      const updated = result.data as { description: string; title_edited_at: string | null }
      setTransactions((prev) =>
        prev.map((tx) =>
          tx.id === target.id
            ? { ...tx, description: updated.description, title_edited_at: updated.title_edited_at }
            : tx,
        ),
      )
      toast({ title: t('edit_title_saved') })
      return true
    } catch {
      toast({ title: t('edit_title_failed'), variant: 'destructive' })
      return false
    }
  }

  function handleSkvBokfor(row: StoredSkattekontoTransaction) {
    // Prefer the enriched row (booking_suggestion) when it's in state:
    // history-view callers only hold the stored shape.
    setSkvBookTarget(skvRows.find((r) => r.id === row.id) ?? row)
  }

  /**
   * Single-row booking succeeded (inline dialog): exit animation, local
   * journal_entry_id patch (no refetch), and one toast linking the verifikat.
   */
  function handleSkvBooked(rowId: string, result: SkattekontoBatchRowResult) {
    setSkvBookTarget(null)
    // A skattekonto booking moves no public.transactions row: the listed booked balances
    // would keep the amount from before it.
    refreshListedBalances()
    skvSelection.deselect([rowId])
    setExitingIds((prev) => new Set(prev).add(rowId))
    setTimeout(() => {
      setSkvRows((prev) =>
        prev.map((r) =>
          r.id === rowId && result.journal_entry_id
            ? { ...r, journal_entry_id: result.journal_entry_id }
            : r,
        ),
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(rowId)
        return next
      })
    }, 350)

    const voucherLabel =
      result.voucher_series && result.voucher_number != null
        ? formatVoucher({
            voucher_series: result.voucher_series,
            voucher_number: result.voucher_number,
          })
        : null
    toast({
      title: t('skv_booked_title'),
      description: voucherLabel
        ? t('skv_booked_description', { voucher: voucherLabel })
        : undefined,
      action: result.journal_entry_id ? (
        <ToastAction altText={t('skv_booked_show')} asChild>
          <Link href={`/bookkeeping/${result.journal_entry_id}`}>
            {t('skv_booked_show')}
          </Link>
        </ToastAction>
      ) : undefined,
    })
  }

  function toggleSkvSelect(id: string, extend?: boolean) {
    skvSelection.toggle(id, extend)
  }

  async function handleSkvUnignore(id: string) {
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${id}/ignore`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_ignored: false }),
        },
      )
      if (!res.ok) {
        toast({ title: t('skv_ignore_undo_failed'), variant: 'destructive' })
        return
      }
      setSkvRows((prev) =>
        prev.map((r) => (r.id === id ? { ...r, is_ignored: false } : r)),
      )
      // The skattekonto's balance including unbooked rows counts the row again.
      refreshListedBalances()
    } catch {
      toast({ title: t('skv_ignore_undo_failed'), variant: 'destructive' })
    }
  }

  /**
   * Ignorera a skattekonto row: hides it from the work list without booking
   * (mirrors handleIgnoreTransaction for bank rows; skattekonto rows are
   * never deleted). Confirm up front + Ångra toast; the standing recovery
   * surface is the "Ignorerade" band on the Skattekonto page.
   */
  async function handleSkvIgnore(row: StoredSkattekontoTransaction) {
    const ok = await confirm(
      {
        title: t('skv_ignore_confirm_title'),
        description: t('skv_ignore_confirm_body', {
          text: row.transaktionstext,
          amount: formatCurrency(Number(row.belopp_skatteverket)),
          date: formatDate(row.transaktionsdatum),
        }),
        confirmLabel: t('skv_ignore_confirm_cta'),
        cancelLabel: t('skv_ignore_confirm_cancel'),
        variant: 'warning',
      },
      async () => {
        const res = await fetch(
          `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${row.id}/ignore`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_ignored: true }),
          },
        )
        if (!res.ok) {
          const json = await res.json().catch(() => ({}))
          toast({
            title: t('skv_ignore_failed'),
            description: getErrorMessage(json, { statusCode: res.status }),
            variant: 'destructive',
          })
          throw new Error('skv ignore failed')
        }
      },
    )
    if (!ok) return
    // An ignored row leaves the balance including unbooked rows (the realtime feed watches bank rows only).
    refreshListedBalances()

    skvSelection.deselect([row.id])
    setExitingIds((prev) => new Set(prev).add(row.id))
    setTimeout(() => {
      setSkvRows((prev) =>
        prev.map((r) => (r.id === row.id ? { ...r, is_ignored: true } : r)),
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(row.id)
        return next
      })
    }, 350)
    toast({
      title: t('skv_ignored_title'),
      action: (
        <ToastAction
          altText={t('skv_ignore_undo')}
          onClick={() => void handleSkvUnignore(row.id)}
        >
          {t('skv_ignore_undo')}
        </ToastAction>
      ),
    })
  }

  /**
   * Bulk "Bokför valda": one confirmed summary → server-side draft+commit
   * per row via bokfor-batch (chunked so batchProgress moves), then ONE
   * aggregate toast and a local state patch with the exit animation.
   */
  async function handleSkvBulkConfirm() {
    // Re-check eligibility at submit time: a refetch may have attached a
    // duplicate hint or booked a row while the selection sat idle.
    const ids = skvBookableSelectedRows.map((r) => r.id)
    if (ids.length === 0) {
      setSkvBulkConfirmOpen(false)
      skvSelection.clear()
      return
    }
    setSkvBulkConfirmOpen(false)
    setSkvBulkSubmitting(true)
    setBatchProgress({ done: 0, total: ids.length })

    let results: SkattekontoBatchRowResult[] = []
    try {
      results = await bookSkattekontoRows(ids, (done) => setBatchProgress({ done, total: ids.length }))
    } finally {
      setBatchProgress(null)
      setSkvBulkSubmitting(false)
    }

    // Rows that got a journal entry (posted, or a kept draft on
    // COMMIT_FAILED) leave the inbox: patch locally instead of refetching.
    const patched = new Map<string, string>()
    for (const r of results) {
      if (r.journal_entry_id) patched.set(r.id, r.journal_entry_id)
    }
    if (patched.size > 0) {
      // Booked on the skattekonto: no public.transactions event refreshes the booked balances.
      refreshListedBalances()
      setExitingIds((prev) => {
        const next = new Set(prev)
        for (const id of patched.keys()) next.add(id)
        return next
      })
      setTimeout(() => {
        setSkvRows((prev) =>
          prev.map((r) =>
            patched.has(r.id) ? { ...r, journal_entry_id: patched.get(r.id)! } : r,
          ),
        )
        setExitingIds((prev) => {
          const next = new Set(prev)
          for (const id of patched.keys()) next.delete(id)
          return next
        })
      }, 350)
    }
    skvSelection.clear()
    toastSkvBulkOutcome(results)
  }

  function handleSkvMatched() {
    // After a successful match, drop the row from the inbox: it's now
    // linked to a verifikat. Trigger an exit animation first.
    refreshListedBalances()
    if (skvMatchTarget) {
      const id = skvMatchTarget.id
      setExitingIds(prev => new Set(prev).add(id))
      setTimeout(() => {
        setSkvRows(prev => prev.filter(r => r.id !== id))
        setExitingIds(prev => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }, 350)
    }
  }

  function handleTransactionBooked(
    transactionId: string,
    journalEntryId: string,
    attachedDocumentId?: string | null,
    // True when the duplicate guard's match action LINKED the transaction to
    // an existing voucher instead of creating a new one.
    matched?: boolean,
  ) {
    setExitingIds((prev) => new Set(prev).add(transactionId))
    setTimeout(() => {
      setTransactions((prev) =>
        prev.map((t) =>
          t.id === transactionId
            ? {
                ...t,
                is_business: true,
                journal_entry_id: journalEntryId,
                // Existing pin wins: the link route only pins when the tx
                // had none (document_id IS NULL guard).
                document_id: t.document_id ?? attachedDocumentId ?? null,
              }
            : t
        )
      )
      setExitingIds((prev) => {
        const next = new Set(prev)
        next.delete(transactionId)
        return next
      })
    }, 350)
    setBookingDialogOpen(false)
    setBookingDialogTransaction(null)
    setBookingDialogTemplate(null)
    setBookingDialogProposalLines(null)
    setBookingDialogLineDescription(null)
    if (matched) {
      toast({ title: 'Bankhändelsen kopplad', description: 'Inget nytt har bokförts.' })
    } else {
      toast({ title: 'Bokförd' })
    }
  }

  function openAttachDocumentDialog(transaction: TransactionWithInvoice) {
    setAttachDocTx(transaction)
  }

  // The booking dialogs pin a document to the row the moment it is attached
  // there, and take it off on its x (crm#1101): the list follows, so the
  // row shows its underlag and the next open starts with it. The dialogs
  // revalidate the underlag read and tell the inbox card themselves.
  function handleUnderlagChanged(transactionId: string, documentId: string | null) {
    setTransactions((prev) =>
      prev.map((t) => (t.id === transactionId ? { ...t, document_id: documentId } : t))
    )
  }

  function handleDocumentAttached(transactionId: string, documentId: string) {
    setTransactions((prev) =>
      prev.map((t) => (t.id === transactionId ? { ...t, document_id: documentId } : t))
    )
    // The drawer and the review read the underlag through SWR; without this
    // the receipt only appeared there on the next revalidation.
    void revalidateUnderlag(transactionId)
    // Booked row: the attach route propagated the doc onto the verifikation,
    // so flip the JE status optimistically too. Read the JE id off the
    // dialog's own subject (attachDocTx), not the transactions snapshot:
    // the list may have changed (load-more, booking) while the dialog was
    // open, and a stale find() would silently skip the badge flip.
    const jeId =
      attachDocTx?.id === transactionId ? attachDocTx.journal_entry_id : null
    if (jeId) {
      setJeUnderlagStatus((prev) => ({ ...prev, [jeId]: 'has' }))
    }
  }

  /**
   * "Ta bort underlag" (#2132): confirm, then DELETE attach-document. On
   * success the pin is cleared in the list, in the attach dialog's own row
   * snapshot, and in the inbox card's optimistic override. A 409 (doc already
   * on a verifikation, or the row changed under us) shows the route's Swedish
   * message verbatim; other failures map through get-error-message.
   */
  async function handleDetachDocument(tx: TransactionWithInvoice) {
    // Same idiom as Ignorera: the pin is reversible (re-attach), but the
    // indicator vanishes immediately, so confirm before the write.
    const ok = await confirm({
      title: tDetach('confirm_title'),
      description: tDetach('confirm_body', {
        description: tx.description,
        amount: formatCurrency(tx.amount, tx.currency),
      }),
      confirmLabel: tDetach('confirm_label'),
      cancelLabel: tDetach('cancel_label'),
      variant: 'warning',
    })
    if (!ok) return

    try {
      const res = await fetch(`/api/transactions/${tx.id}/attach-document`, { method: 'DELETE' })
      const result: unknown = await res.json().catch(() => null)
      const errorBody = (result as { error?: unknown } | null)?.error
      if (!res.ok || errorBody) {
        // 409 = the doc already became räkenskapsinformation: the route's
        // Swedish message says so and names the storno path; keep it verbatim.
        toast({
          title: tDetach('toast_failed'),
          description: resolveDetachErrorMessage(res.status, result),
          variant: 'destructive',
        })
        return
      }
      setTransactions((prev) =>
        prev.map((row) => (row.id === tx.id ? { ...row, document_id: null } : row))
      )
      void revalidateUnderlag(tx.id)
      // The attach dialog renders its "already attached" hint off its own
      // snapshot of the row, not the list.
      setAttachDocTx((prev) => (prev?.id === tx.id ? { ...prev, document_id: null } : prev))
      // Drop the inbox card's optimistic "attached" override (set by the
      // upload path through the matching -linked event).
      window.dispatchEvent(
        new CustomEvent('Accounted:transaction-document-unlinked', {
          detail: { transaction_id: tx.id },
        })
      )
      toast({ title: tDetach('toast_done') })
    } catch {
      toast({ title: tDetach('toast_failed'), variant: 'destructive' })
    }
  }

  // Batch mode handlers

  // Bounded pool for the per-row batch requests: parallel enough that a
  // 20-row batch finishes in a few round trips instead of 20 serialized ones,
  // bounded so 100 selected rows never fan out as 100 concurrent requests.
  // The bulkbar counter ticks per completed row.
  const BATCH_CONCURRENCY = 5

  function toggleBatchSelect(id: string, extend?: boolean) {
    bankSelection.toggle(id, extend)
  }

  function exitBatchMode() {
    bankSelection.clear()
    skvSelection.clear()
  }

  async function handleBatchDelete() {
    // Only user-created rows can be deleted; imported (bank sync / CSV) rows are
    // ignore-only. Split the selection so we never fire a delete the server
    // would 409, and tell the user how many were skipped. Mirrors the server
    // guard in DELETE /api/transactions/[id].
    const selected = Array.from(selectedIds)
    const ids: string[] = []
    let skippedImported = 0
    for (const id of selected) {
      const tx = transactions.find((t) => t.id === id)
      if (tx && isImportedTransaction(tx)) skippedImported++
      else ids.push(id)
    }

    if (ids.length === 0) {
      toast({
        title: 'Inget att ta bort',
        description: 'De valda transaktionerna är importerade och kan bara ignoreras, inte raderas.',
        variant: 'destructive',
      })
      return
    }

    const ok = await confirm({
      title: `Ta bort ${ids.length} transaktioner?`,
      description:
        skippedImported > 0
          ? `${skippedImported} importerade transaktioner hoppas över (de kan bara ignoreras). Åtgärden kan inte ångras.`
          : 'Åtgärden kan inte ångras.',
      confirmLabel: 'Ta bort',
      variant: 'destructive',
    })
    if (!ok) return

    const deletedIds = new Set<string>()
    setBatchProgress({ done: 0, total: ids.length })
    let completed = 0
    const results = await mapWithConcurrency(ids, BATCH_CONCURRENCY, async (id) => {
      let deleted = false
      try {
        const response = await fetch(`/api/transactions/${id}`, { method: 'DELETE' })
        deleted = response.ok
      } catch {
        deleted = false
      }
      completed++
      setBatchProgress({ done: completed, total: ids.length })
      return deleted
    })
    let successes = 0
    const failures: string[] = []
    ids.forEach((id, i) => {
      if (results[i]) {
        successes++
        deletedIds.add(id)
      } else {
        const tx = transactions.find((t) => t.id === id)
        failures.push(tx?.description || id)
      }
    })
    if (deletedIds.size > 0) {
      setTransactions((prev) => prev.filter((t) => !deletedIds.has(t.id)))
    }
    setBatchProgress(null)
    if (failures.length === 0 && skippedImported === 0) {
      toast({ title: 'Klart', description: `${successes} transaktioner borttagna` })
    } else {
      const parts = [`${successes} borttagna`]
      if (failures.length > 0) parts.push(`${failures.length} misslyckades`)
      if (skippedImported > 0) parts.push(`${skippedImported} importerade kunde inte raderas`)
      toast({
        title: 'Delvis klart',
        description: parts.join(', '),
        variant: 'destructive',
      })
    }
    exitBatchMode()
  }

  async function handleBatchIgnore() {
    const bankIds = Array.from(selectedIds)
    // The selection can outlive a refetch: only rows that are still
    // ignorable go to the server (a booked skattekonto row would 409).
    const skvIgnorable = skvSelectedRows.filter(isSkvSelectable)
    const skvIds = skvIgnorable.map((r) => r.id)
    const total = bankIds.length + skvIds.length
    if (total === 0) return
    // Rows with a booking suggestion and no duplicate hint look like
    // affärshändelser that should be booked (BFL 5 kap.), not ignored. The
    // ignore stays allowed (a migrated backlog is exactly such rows, already
    // in the imported books), but the dialog says how many of them there
    // are so the choice is informed, not accidental.
    const skvLikelyBusiness = skvBookableSelectedRows.length
    const body =
      bankIds.length > 0 && skvIds.length > 0
        ? t('batch_ignore_confirm_body_mixed')
        : skvIds.length > 0
          ? t('batch_ignore_confirm_body_skv')
          : t('batch_ignore_confirm_body_bank')
    const ok = await confirm({
      title: t('batch_ignore_confirm_title', { count: total }),
      description:
        skvLikelyBusiness > 0
          ? `${body} ${t('batch_ignore_confirm_skv_suggested', { count: skvLikelyBusiness })}`
          : body,
      confirmLabel: t('batch_ignore_confirm_cta'),
      cancelLabel: t('batch_ignore_confirm_cancel'),
      variant: 'warning',
    })
    if (!ok) return

    setBatchProgress({ done: 0, total })
    let completed = 0
    const tick = () => {
      completed++
      setBatchProgress({ done: completed, total })
    }
    const bankResults = await mapWithConcurrency(bankIds, BATCH_CONCURRENCY, async (id) => {
      let ignored = false
      try {
        const res = await fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })
        ignored = res.ok
      } catch {
        ignored = false
      }
      tick()
      return ignored
    })
    // Same endpoint as the per-row Ignorera on SkattekontoInboxCard; there is
    // no batch variant, and 5-wide concurrency keeps this snappy for the
    // migration-sized backlogs it exists for.
    const skvResults = await mapWithConcurrency(skvIds, BATCH_CONCURRENCY, async (id) => {
      let ignored = false
      try {
        const res = await fetch(
          `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${id}/ignore`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_ignored: true }),
          },
        )
        ignored = res.ok
      } catch {
        ignored = false
      }
      tick()
      return ignored
    })
    const ignoredBank = new Set(bankIds.filter((_, i) => bankResults[i]))
    const ignoredSkv = new Set(skvIds.filter((_, i) => skvResults[i]))
    const successes = ignoredBank.size + ignoredSkv.size
    const failed = total - successes

    if (successes > 0) {
      // Ignored rows leave the balances including unbooked rows.
      refreshListedBalances()
      setExitingIds((prev) => {
        const next = new Set(prev)
        for (const id of ignoredBank) next.add(id)
        for (const id of ignoredSkv) next.add(id)
        return next
      })
      setTimeout(() => {
        if (ignoredBank.size > 0) {
          setTransactions((prev) =>
            prev.map((t) => (ignoredBank.has(t.id) ? { ...t, is_ignored: true } : t))
          )
        }
        if (ignoredSkv.size > 0) {
          setSkvRows((prev) =>
            prev.map((r) => (ignoredSkv.has(r.id) ? { ...r, is_ignored: true } : r))
          )
        }
        setExitingIds((prev) => {
          const next = new Set(prev)
          for (const id of ignoredBank) next.delete(id)
          for (const id of ignoredSkv) next.delete(id)
          return next
        })
      }, 350)
    }
    setBatchProgress(null)
    if (failed === 0) {
      // Restore lives where the rows now live: Alla → Ignorerade on this page
      // for bank rows, the Skattekonto page for skattekonto rows.
      toast({
        title: t('batch_done_title'),
        description: t('batch_ignore_done_description', { count: successes }),
        action:
          ignoredBank.size > 0 ? (
            <ToastAction
              altText={t('batch_ignore_show_ignored_alt')}
              onClick={() => {
                setHistoryFilter('ignored')
                setMode('history')
              }}
            >
              {t('batch_ignore_show_ignored')}
            </ToastAction>
          ) : (
            <ToastAction altText={t('batch_ignore_open_skattekonto_alt')} asChild>
              <Link href="/skattekonto">{t('batch_ignore_open_skattekonto')}</Link>
            </ToastAction>
          ),
      })
    } else {
      toast({
        title: t('batch_partial_title'),
        description: t('batch_ignore_partial_description', { success: successes, failed }),
        variant: 'destructive',
      })
    }
    exitBatchMode()
  }

  /**
   * Show the parked duplicate candidates and resolve with the user's answer,
   * so the batch tail can await it and still narrate the outcome once.
   */
  function askBatchDuplicates(deferred: DeferredDuplicateBooking[]): Promise<boolean> {
    const rows: BatchDuplicateRow[] = deferred.map((item) => {
      const tx = transactions.find((t) => t.id === item.transactionId)
      return {
        transactionId: item.transactionId,
        date: tx?.date ?? null,
        description: tx?.description ?? null,
        amount: tx?.amount ?? null,
        currency: tx?.currency ?? null,
        candidate: item.candidate,
      }
    })
    return new Promise<boolean>((resolve) => {
      batchDuplicateAnswerRef.current = resolve
      setBatchDuplicateRows(rows)
    })
  }

  function answerBatchDuplicates(confirmed: boolean) {
    setBatchDuplicateRows(null)
    const resolve = batchDuplicateAnswerRef.current
    batchDuplicateAnswerRef.current = null
    resolve?.(confirmed)
  }

  /**
   * Show the filed-momsperiod warning for the rows a batch held back, each
   * distinct warning once, and resolve with the person's answer.
   */
  function askBatchFiledVat(held: Array<{ warning: VoucherWarning }>): Promise<boolean> {
    const distinct = new Map<string, VoucherWarning>()
    for (const { warning } of held) if (!distinct.has(warning.message_sv)) distinct.set(warning.message_sv, warning)
    return new Promise<boolean>((resolve) => {
      batchFiledVatAnswerRef.current = resolve
      setBatchFiledVatAsk({ warnings: [...distinct.values()], count: held.length })
    })
  }

  function answerBatchFiledVat(confirmed: boolean) {
    setBatchFiledVatAsk(null)
    const resolve = batchFiledVatAnswerRef.current
    batchFiledVatAnswerRef.current = null
    resolve?.(confirmed)
  }

  async function handleBatchCategorize(category: TransactionCategory, vatTreatment?: VatTreatment, reverseChargeKind?: ReverseChargeKind) {
    const ids = Array.from(selectedIds)
    // Fresh collector per batch: rows the guard flags park here instead of
    // fighting over the single-row modal slot.
    batchDuplicatesRef.current = []
    batchFiledVatRef.current = []
    batchUncheckedRef.current = 0
    setBatchProgress({ done: 0, total: ids.length })
    let completed = 0
    const results = await mapWithConcurrency(ids, BATCH_CONCURRENCY, async (id) => {
      // silent: rows still animate out and decrement the count through
      // finishBooking, but the narration is the single aggregate toast below
      // instead of one "Bokförd" toast per row stacking over the list.
      const outcome = await runCategorize({
        id,
        isBusiness: true,
        category,
        vatTreatment,
        // The box the person named for the selection (BatchCategorySelector).
        reverseChargeKind,
        confirmNoMatch: false,
        silent: true,
        inBulk: true,
      })
      completed++
      setBatchProgress({ done: completed, total: ids.length })
      return outcome
    })
    setBatchProgress(null)
    setShowBatchSelector(false)
    // Success is the server's 2xx (outcome.ok), not a non-null journal entry
    // id: a flag-flip booking returns 200 with a null id and must not be
    // narrated as "misslyckades" after finishBooking already animated it out.
    // Rows the duplicate guard flagged are neither: they are held back for the
    // one confirmation below.
    let tally = tallyBatchOutcomes(ids, results)
    const deferred = batchDuplicatesRef.current
    batchDuplicatesRef.current = []
    if (deferred.length > 0 && (await askBatchDuplicates(deferred))) {
      // "Bokför alla ändå": replay every parked retry through the same bounded
      // pool. Each carries its own force binding to the candidate the user just
      // reviewed, so the server re-detects and a stale id cannot wave the guard
      // away. The retry pass replaces the held-back count, never adds to it.
      setBatchProgress({ done: 0, total: deferred.length })
      const retried = await runDeferredDuplicateRetries(
        deferred,
        BATCH_CONCURRENCY,
        (done, total) => setBatchProgress({ done, total }),
      )
      setBatchProgress(null)
      tally = foldDeferredRetries(tally, retried)
    }
    // The rows dated in a filed momsperiod whose booking changes the underlag
    // for that declaration, a confirmed duplicate among them: one question,
    // then every parked retry with its confirmation.
    const heldFiledVat = batchFiledVatRef.current
    batchFiledVatRef.current = []
    if (heldFiledVat.length > 0 && (await askBatchFiledVat(heldFiledVat))) {
      setBatchProgress({ done: 0, total: heldFiledVat.length })
      const retried = await runDeferredDuplicateRetries(
        heldFiledVat,
        BATCH_CONCURRENCY,
        (done, total) => setBatchProgress({ done, total }),
      )
      setBatchProgress(null)
      tally = foldFiledVatRetries(tally, retried)
    }
    // One Ångra-alla for the whole batch: it runs the same storno endpoint as
    // the per-row toast's Ångra, which requires a posted journal entry, so
    // only rows that actually got one are undoable. A successful flag-flip
    // row (ok, null id) has no verifikat to reverse.
    const undoableIds = tally.undoableIds
    // The rows that made a verifikat, once for the whole batch.
    if (undoableIds.length > 0) askNearSuggestionsAgain()
    const undoAllAction =
      undoableIds.length > 0 ? (
        <ToastAction
          altText={t('batch_undo_all_alt')}
          onClick={() => void undoBatchCategorize(undoableIds)}
        >
          {t('batch_undo_all')}
        </ToastAction>
      ) : undefined
    const unchecked: AnswerWarning[] =
      batchUncheckedRef.current > 0
        ? [{ code: 'DUPLICATE_CHECK_FAILED', message: t('batch_categorize_duplicate_unchecked', { count: batchUncheckedRef.current }) }]
        : []
    if (tally.failedCount === 0 && tally.deferredCount === 0 && tally.filedVatHeldCount === 0) {
      const booked = t('batch_categorize_done_description', { count: tally.successCount })
      toast({ ...outcomeToast({ title: t('batch_done_title'), description: booked }, unchecked, errorLocale), action: undoAllAction })
    } else {
      // Held-back rows are the user's own choice, not a failure: they get a
      // sentence of their own and only a real failure turns the toast
      // destructive.
      const booked =
        tally.failedCount > 0
          ? t('batch_categorize_partial_description', {
              success: tally.successCount,
              failed: tally.failedCount,
            })
          : t('batch_categorize_done_description', { count: tally.successCount })
      // Why the failed rows were refused, one sentence per reason with its
      // row count (for #206): "2 misslyckades" alone left nothing to act on.
      const details = [
        ...tally.failureReasons.map((group) =>
          t('batch_categorize_failed_reason', { count: group.count, reason: group.reason }),
        ),
        ...(tally.deferredCount > 0
          ? [t('batch_categorize_duplicates_held_back', { count: tally.deferredCount })]
          : []),
        ...(tally.filedVatHeldCount > 0
          ? [t('batch_categorize_filed_vat_held_back', { count: tally.filedVatHeldCount })]
          : []),
      ]
      toast({
        ...outcomeToast({
          title: t('batch_partial_title'),
          description: details.length > 0 ? `${booked}. ${details.join(' ')}` : booked,
          ...(tally.failedCount > 0 ? { variant: 'destructive' as const } : {}),
        }, unchecked, errorLocale),
        action: undoAllAction,
      })
    }
    exitBatchMode()
  }

  /**
   * Ångra alla for a batch booking: storno-reverses every booked row through
   * the same single undo endpoint as the per-row Ångra (undoCategorize), with
   * the same bounded pool, then restores the rows into the inbox in one state
   * patch and reports the outcome once.
   */
  async function undoBatchCategorize(ids: string[]) {
    const results = await mapWithConcurrency(ids, BATCH_CONCURRENCY, async (id) => {
      try {
        const res = await undoCategorize(id)
        return res.ok
      } catch {
        // counted as not undone: the report below names it
        return false
      }
    })
    const undoneIds = new Set(ids.filter((_, i) => results[i]))
    // Record the undos BEFORE patching state: any finishBooking timer still
    // pending for these rows must see them as undone, or it would re-apply
    // the booked shape over the restore below.
    for (const undoneId of undoneIds) undoneIdsRef.current.add(undoneId)
    if (undoneIds.size > 0) {
      refreshListedBalances()
      setTransactions((prev) =>
        prev.map((tx) =>
          undoneIds.has(tx.id)
            ? {
                ...tx,
                is_business: null,
                category: null as unknown as TransactionCategory,
                journal_entry_id: null,
              }
            : tx,
        ),
      )
    }
    const failed = ids.length - undoneIds.size
    if (failed === 0) {
      toast({
        title: t('undone_title'),
        description: t('batch_undo_done_description', { count: undoneIds.size }),
      })
    } else {
      toast({
        title: t('batch_undo_partial_title'),
        description: t('batch_undo_partial_description', { success: undoneIds.size, failed }),
        variant: 'destructive',
      })
    }
  }

  function openMatchDialog(transaction: TransactionWithInvoice) {
    setSelectedTransaction(transaction)
    // An invoice hint wins when both are present (mirrors the inbox card's
    // label precedence); the ROT/RUT payout and the utlägg repayment have
    // their own confirm dialogs.
    const dialog = suggestedMatchDialog(transaction)
    if (dialog === 'rot_rut') {
      setRotRutMatchDialogOpen(true)
      return
    }
    if (dialog === 'expense_payout') {
      setExpensePayoutDialogOpen(true)
      return
    }
    setMatchDialogOpen(true)
  }

  function openCategoryDialog(transaction: TransactionWithInvoice, anchor?: HTMLElement) {
    setTemplatePickerTransaction(transaction)
    setTemplatePickerAnchor(anchor ?? null)
    // Opened from the row, not by "Byt": no review's underlag to carry.
    setTemplatePickerUnderlag(null)
    setTemplatePickerOpen(true)
  }

  // The one door into the review: a proposal, and whether the person picked it.
  // Opened from the picker "Byt" opened, it gets the underlag the closed
  // review held; every other way in starts without one.
  function openReview(transaction: TransactionWithInvoice, proposal: BookingProposal, picked: boolean) {
    // With the booking screen switched on, the row opens there with the
    // proposal used (a pick, or one the server would not book unreviewed).
    if (bookingScreen) {
      setTemplatePickerOpen(false)
      setTemplatePickerUnderlag(null)
      stagePickedProposal(transaction.id, proposal)
      forgetToBookRows()
      router.push(
        bookingScreenHref({ kind: 'transaction', transactionId: transaction.id, account: null, picked: true }, `/transactions${window.location.search}`),
      )
      return
    }
    const underlag = underlagForReview(templatePickerUnderlag, {
      transactionId: transaction.id,
      fromPicker: templatePickerOpen,
    })
    setTemplatePickerOpen(false)
    setTemplatePickerUnderlag(null)
    setQuickReview({ transaction, proposal, picked, underlag })
    setQuickReviewOpen(true)
  }

  function handleTemplateSelected(template: BookingTemplate, txOverride?: TransactionWithInvoice) {
    const tx = txOverride ?? templatePickerTransaction
    if (!tx) return
    openReview(tx, proposalFromTemplate(template, 'manual'), true)
  }

  // With the booking screen switched on, Bokför on a row opens the row there,
  // as from Att bokföra and Hem: the screen offers the row's suggestion. Each
  // door from here into the screen drops Att bokföra's cached rows first
  // (forgetToBookRows): the screen steps through the rows open now.
  function openRowOnBookingScreen(transaction: TransactionWithInvoice) {
    forgetToBookRows()
    router.push(bookingScreenHref({ kind: 'transaction', transactionId: transaction.id, account: null }, `/transactions${window.location.search}`))
  }

  // Bokför on a row that carries a proposal goes straight to the
  // review with that template set; no picker in between.
  function bookProposal(transaction: TransactionWithInvoice) {
    const s = rowProposalFor(transaction)
    if (!s) return bookingScreen ? openRowOnBookingScreen(transaction) : openCategoryDialog(transaction)
    // Booked from the row (booksFromRow); Ångra sits on the toast, and the
    // server judges it again.
    if (booksFromRow(s)) return void bookDirect(transaction, s)
    if (bookingScreen) return openRowOnBookingScreen(transaction)
    openReview(transaction, s, false)
  }

  // Book a proposal exactly as it would be shown: one body for every kind
  // (lib/bookkeeping/proposal.ts), one call, the same toasts and undo.
  async function bookProposalNow(
    transaction: TransactionWithInvoice,
    proposal: BookingProposal,
    extras: {
      dimensions?: Record<string, string>
      vatAmount?: number
      narration?: string
      reviewShown: boolean
      onReviewRequired?: () => void
    },
  ): Promise<{ ok: boolean; journalEntryId: string | null }> {
    const body = categorizeBodyFor(proposal, { dimensions: extras.dimensions, vatAmount: extras.vatAmount })
    return runCategorize({
      id: transaction.id,
      isBusiness: true,
      category: body.category,
      vatTreatment: body.vat_treatment,
      reverseChargeKind: body.reverse_charge_kind,
      accountOverride: body.account_override,
      templateId: body.template_id,
      counterpartyTemplateId: body.counterparty_template_id,
      clearingRef: body.clearing_ref,
      proposalId: body.proposal_id,
      reviewShown: extras.reviewShown,
      onReviewRequired: extras.onReviewRequired,
      dimensions: body.dimensions,
      vatAmount: body.vat_amount,
      confirmNoMatch: false,
      narration: extras.narration,
    })
  }

  async function bookDirect(transaction: TransactionWithInvoice, s: BookingProposal) {
    await bookProposalNow(transaction, s, {
      dimensions: s.default_dimensions ?? undefined,
      narration: `${s.name_sv} · ${whyFor(s)}`,
      reviewShown: false,
      onReviewRequired: () => openReview(transaction, s, false),
    })
  }

  // A counterpart picked in the picker: the same proposal the row carries.
  function handleOpenTemplateReview(transaction: TransactionWithInvoice, templateId: string) {
    const proposal = templateSuggestions[transaction.id]?.find((ts) => ts.template_id === templateId)
    if (!proposal) {
      // The suggestion list went stale under the open modal (refetch, or the
      // template was deleted in another tab). Say so instead of swallowing
      // the click.
      toast({
        title: t('counterparty_suggestion_gone_title'),
        description: t('counterparty_suggestion_gone_description'),
        variant: 'destructive',
      })
      return
    }
    openReview(transaction, proposal, true)
  }

  // "Byt": the review closes for the picker and hands over the underlag
  // attached in it, so the review the pick opens still has it (PostHog PH 118).
  function handleChangeTemplate(underlag: ReviewUnderlag | null) {
    setQuickReviewOpen(false)
    if (quickReview?.transaction) {
      setTemplatePickerTransaction(quickReview.transaction)
      setTemplatePickerUnderlag(underlag ? { ...underlag, transactionId: quickReview.transaction.id } : null)
      setTemplatePickerOpen(true)
    }
  }

  function handleManualBooking() {
    setTemplatePickerOpen(false)
    // With the booking screen switched on, "Bokför manuellt" opens the row
    // there (betalning, underlag and kontering on one page) instead of the
    // dialog.
    if (templatePickerTransaction && bookingScreen) {
      forgetToBookRows()
      router.push(bookingScreenHref({ kind: 'transaction', transactionId: templatePickerTransaction.id, account: null }, `/transactions${window.location.search}`))
      return
    }
    if (templatePickerTransaction) {
      setBookingDialogTransaction(templatePickerTransaction)
      setBookingDialogTemplate(null)
      setBookingDialogProposalLines(null)
    setBookingDialogLineDescription(null)
      setBookingDialogAccount(null)
      setBookingDialogOpen(true)
    }
  }

  // "Andra rader" on the proposal view: close the review and reopen the
  // manual booking dialog prefilled with the exact lines the preview showed.
  // The transaction comes from the dialog itself (its enriched mirror), not
  // from quickReview state: an in-dialog SEK-rate backfill lives only on the
  // enriched row, and the booking dialog stamps the settlement leg's FX
  // metadata from that row's exchange_rate.
  function handleEditProposedLines(
    lines: ProposalLine[],
    transaction: TransactionWithInvoice,
    clearingRef: { proposer: string; ref: string } | null,
  ) {
    setQuickReviewOpen(false)
    setBookingDialogTransaction(transaction)
    setBookingDialogTemplate(null)
    setBookingDialogAccount(null)
    setBookingDialogProposalLines(lines)
    setBookingDialogClearingRef(clearingRef)
    // The review's own words for what this is: the edit view opens with the
    // business line already saying it, instead of an empty Radtext.
    setBookingDialogLineDescription(quickReview?.proposal.name_sv ?? null)
    setBookingDialogOpen(true)
  }

  // Account picked from the template picker's "Konton" search group
  // (issue #1877): same route as "Bokför manuellt", with the picked account
  // prefilled on the counter line of the journal entry form.
  function handlePickAccount(accountNumber: string) {
    if (!templatePickerTransaction) return
    if (bookingScreen) {
      setTemplatePickerOpen(false)
      forgetToBookRows()
      router.push(bookingScreenHref({ kind: 'transaction', transactionId: templatePickerTransaction.id, account: accountNumber }, `/transactions${window.location.search}`))
      return
    }
    setBookingDialogTransaction(templatePickerTransaction)
    setBookingDialogTemplate(null)
    setBookingDialogProposalLines(null)
    setBookingDialogLineDescription(null)
    setBookingDialogAccount(accountNumber)
    setTemplatePickerOpen(false)
    setBookingDialogOpen(true)
  }

  // Complex (multi-leg or otherwise non-convertible) library template picked
  // from the transaction modal: route into the manual booking dialog with
  // the template pre-applied against the transaction's amount.
  function handlePickLibraryTemplate(raw: BookingTemplateLibrary) {
    if (!templatePickerTransaction) return
    setBookingDialogTransaction(templatePickerTransaction)
    setBookingDialogTemplate(raw)
    setBookingDialogProposalLines(null)
    setBookingDialogLineDescription(null)
    setBookingDialogAccount(null)
    setTemplatePickerOpen(false)
    setBookingDialogOpen(true)
  }

  async function handleQuickReviewConfirm(
    id: string,
    proposal: BookingProposal,
    extras: { dimensions?: Record<string, string>; vatAmount?: number },
  ): Promise<string | null> {
    const tx = quickReview?.transaction
    const { journalEntryId } = tx && tx.id === id
      ? await bookProposalNow(tx, proposal, { ...extras, reviewShown: true })
      : { journalEntryId: null }
    // Always close: whether the server created a verifikation, returned a
    // structured 4xx (ACCOUNTS_NOT_IN_CHART, INVALID_MAPPING, …), or hit a
    // partial-success path. The toast from runCategorize already communicates
    // the outcome; keeping the dialog open serves no purpose.
    setQuickReviewOpen(false)
    setQuickReview(null)
    return journalEntryId
  }

  const templatePickerProps: ComponentProps<typeof TemplatePicker> = {
    direction: templatePickerTransaction && templatePickerTransaction.amount < 0 ? 'expense' : 'income',
    entityType: entityType as EntityType,
    suggestedTemplates: templatePickerTransaction ? templateSuggestions[templatePickerTransaction.id] : undefined,
    onSelect: handleTemplateSelected,
    onSelectCounterparty: (templateId: string) => {
              if (!templatePickerTransaction) return
              setTemplatePickerOpen(false)
              handleOpenTemplateReview(templatePickerTransaction, templateId)
    },
    onPickLibraryTemplate: handlePickLibraryTemplate,
    onSelectAccount: handlePickAccount,
  }
  const templatePickerSalaryPayout = templatePickerTransaction ? salaryPayoutFor(templatePickerTransaction) : undefined
  const templatePickerSalaryToBook = templatePickerTransaction ? salaryRunToBookFor(templatePickerTransaction) : undefined
  // "Matcha mot befintlig verifikation" on a row a salary run pays out opens
  // with the run's verifikat picked, whichever door opened it.
  const matchVoucherSalaryPayout = matchVoucherTx ? salaryPayoutFor(matchVoucherTx) : undefined
  // Alternate paths as quiet links (concept vact): the templates are the
  // main content, not three stacked buttons.
  const templatePickerLinks = (
    <>
            {/* A booked salary run pays this row out (crm#1685): matched to
                the run's verifikat, never booked a second time. */}
            {templatePickerTransaction && templatePickerSalaryPayout && (
              <button
                type="button"
                className={QUIET_LINK_CLASS}
                onClick={() => {
                  const tx = templatePickerTransaction
                  setTemplatePickerOpen(false)
                  openMatchVoucherDialog(tx)
                }}
              >
                {t('dialog_match_salary_run', { period: templatePickerSalaryPayout.period })}
              </button>
            )}
            {templatePickerSalaryToBook && (
              <button type="button" className={QUIET_LINK_CLASS} onClick={() => openSalaryRun(templatePickerSalaryToBook)}>
                {t('dialog_book_salary_run', { period: templatePickerSalaryToBook.period })}
              </button>
            )}
            <button type="button" className={QUIET_LINK_CLASS} onClick={handleManualBooking}>
              Bokför manuellt
            </button>
            {templatePickerTransaction && templatePickerTransaction.amount > 0 && (
              <button
                type="button"
                className={QUIET_LINK_CLASS}
                onClick={() => {
                  const tx = templatePickerTransaction
                  setTemplatePickerOpen(false)
                  setInvoicePickerTransaction(tx)
                  setInvoicePickerOpen(true)
                }}
              >
                Matcha med faktura
              </button>
            )}
            {/* The outgoing twin (PH 192): the supplier picker, where one
                payment for several supplier invoices is ticked. */}
            {templatePickerTransaction && templatePickerTransaction.amount < 0 && (
              <button
                type="button"
                className={QUIET_LINK_CLASS}
                onClick={() => {
                  const tx = templatePickerTransaction
                  setTemplatePickerOpen(false)
                  setSupplierInvoicePickerTransaction(tx)
                  setSupplierInvoicePickerOpen(true)
                }}
              >
                {t('dialog_pick_supplier_invoice')}
              </button>
            )}
            {templatePickerTransaction && (
              <button
                type="button"
                className={QUIET_LINK_CLASS}
                onClick={() => void handleIgnoreTransaction(templatePickerTransaction)}
              >
                Ignorera transaktionen
              </button>
            )}
    </>
  )

  return (
    <div className="space-y-8">
      {/* Page header (concept scene 10): title + Importera split button */}
      <TransactionStatusBar onOpenCreateDialog={() => setIsDialogOpen(true)} fetchAccounts={fetchAccounts} onSyncAccount={setSyncingAccount} fileAccounts={fileAccounts} onSyncFile={setFileSyncAccount} connectedInView={connectedInView} />
      <FileSyncDialog account={fileSyncAccount} onClose={() => setFileSyncAccount(null)} onSynced={() => { void refreshTransactions(); void globalMutate('/api/reconciliation/accounts?with_status=false&include_manual=false') }} />
      <BankFetchSyncDialog account={syncingAccount} onClose={() => setSyncingAccount(null)} onSynced={() => { void refreshTransactions(); void globalMutate('/api/reconciliation/accounts?with_status=false&include_manual=false') }} />


      {loadFailure && transactions.length > 0 ? (
        // The list could not refresh (or loaded without its older pending
        // rows) while rows are on screen: the rows stay, this line says so,
        // and it takes the place of any softer line (one per page).
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchTransactions(false, true) }}>
          {loadFailure === 'partial' ? t('load_partial') : tCommon('refresh_failed')}
        </AttnLine>
      ) : skvNeedsReconnect && sourceFilter === 'skatteverket' ? (
        // Only while the person is looking at Skatteverket's rows. The dead
        // connection has its own channel on the Skattekonto page and the
        // Konton row (lib/notices predicate), so a line on every visit to the
        // bank list was noise (feedback 2026-09-09). The line still
        // renders only while the connection is actually broken.
        <AttnLine action={{ label: t('skv_reconnect_cta'), href: '/settings/skatteverket' }}>
          {t('skv_reconnect_body')}
        </AttnLine>
      ) : sourceFilter === 'skatteverket' && skvPayment.due ? (
        // The Skattekonto page's line, on the same rows: money to pay in
        // costs kostnadsränta, so it outranks the backlog lines below.
        <SkattekontoPaymentAttnLine due={skvPayment.due} onShow={() => skvPaymentDialogs.setDetailsOpen(true)} />
      ) : ledgerSuggestionNotice ? (
        // The mapping is the cause of the backlog the lines below describe:
        // until the bank account books on the ledger account the imported
        // verifikat use, neither the review list nor the bulk match can find
        // them. So this line wins over both.
        ledgerSuggestionNotice
      ) : (skvLedgerProposals ?? 0) > 0 && skattekontoInSource(effectiveSourceFilter) ? (
        <AttnLine action={{ label: t('skv_ledger_attn_cta'), onClick: () => setSkvLinkAllOpen(true) }}>
          {t('skv_ledger_attn_body', { count: skvLedgerProposals ?? 0, skattekonto: skvAccount })}
        </AttnLine>
      ) : bookPerDay && !previousSystemNotice ? (
        // How the account's rows are booked, for a visit made to book them
        // per day. After the lines about a failed read or the account's
        // mapping; the previous system's line for this account wins, since
        // those rows are booked there already.
        <AttnLine
          tone="info"
          action={
            nextDay && canWrite
              ? {
                  label: nextDay.kindName
                    ? t('book_per_day_select_kind', { date: formatDate(nextDay.date), count: nextDay.ids.length, kind: nextDay.kindName })
                    : t(nextDay.direction === 'in' ? 'book_per_day_select_in' : 'book_per_day_select_out', {
                        date: formatDate(nextDay.date),
                        count: nextDay.ids.length,
                      }),
                  onClick: () => bankSelection.selectOnly(nextDay.ids),
                }
              : undefined
          }
        >
          {t(nextDay ? 'book_per_day_line' : 'book_per_day_none')}
        </AttnLine>
      ) : suggestionItems.length > 0 && mode !== 'review' ? (
        // Migrated-history review nudge. Max one attn line per page
        // (convention 6): the SKV reconnect line wins when both apply.
        <AttnLine
          action={{ label: t('review_attn_cta'), onClick: () => setMode('review') }}
        >
          {t('review_attn_body', { count: suggestionItems.length })}
        </AttnLine>
      ) : previousSystemNotice && effectiveSourceFilter !== 'skatteverket' ? (
        // Rows the previous system booked split, so no single imported bank
        // line pairs with them (crm#1954). After the review nudge: a row with
        // a proposed verifikat is better linked than marked, and is not
        // counted here.
        previousSystemNotice
      ) : null}

      {/* Toolbar: [Att bokföra/Alla-seg] [source ContextPicker] ... [sök] */}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          value={mode}
          onChange={handleModeChange}
          options={[
            // With Att bokföra in the menu the name means that list: this tab is the register's unbooked rows.
            // The count is not known until the rows are read: a 0 then would be a claim.
            {
              value: 'inbox',
              label: t(bookingScreen ? 'mode_inbox_unbooked' : 'mode_inbox'),
              count: isLoading || (loadFailure && transactions.length === 0) ? undefined : inboxScope.inScope,
            },
            { value: 'history', label: t('mode_all') },
            // Review tab exists only while suggestions do (or while the user is
            // standing in it after emptying the list): a permanent third tab
            // would advertise a migrator surface most companies never need.
            ...(suggestionItems.length > 0 || mode === 'review'
              ? [{ value: 'review' as const, label: t('mode_review'), count: suggestionItems.length }]
              : []),
          ]}
        />
        {/* V7 toolbar order: view segments, then the source filter, then the
            search at the right end (one width on every list). */}
        {/* On a phone the picker has a row of its own too: beside the tabs it fitted or not
            depending on the picked account's name and balance, and the list jumped by a row. */}
        {sourceItems.length > 1 && (
          <div className="max-sm:basis-full">
          <ContextPicker
            value={effectiveSourceFilter}
            onChange={(id) => handleSourceFilterChange(id as SourceFilter)}
            triggerLabel={(() => {
              const active =
                sourceItems.find((item) => item.id === effectiveSourceFilter) ?? sourceItems[0]
              // The annotation is a balance: a colon, not a middle dot,
              // which reads as a minus sign in front of an amount on a
              // small screen (PostHog PH 119).
              return active.annotation ? `${active.label}: ${active.annotation}` : active.label
            })()}
            items={sourceItems}
          />
          </div>
        )}
        {/* Quiet cue that a scope change is reconciling behind the rendered
            list (the list itself never swaps to a skeleton for it). */}
        {isScopeRefreshing && (
          // Not on a phone: there the picker and the search fill their rows, so the spinner
          // would get a row of its own and move the list while it shows.
          <SpinnerIcon
            className="h-3.5 w-3.5 animate-spin text-muted-foreground max-sm:hidden"
            aria-label={t('refreshing')}
          />
        )}
        {/* On a phone the search has a row of its own: beside the source picker it wrapped or
            not depending on the picked account's name, and the list jumped by a row. */}
        <ToolbarSearch
          containerClassName={cn(TOOLBAR_SEARCH_END_CLASS, 'basis-full sm:basis-auto')}
          placeholder="Sök transaktioner…"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />
      </div>

      {/* Content based on mode */}
      {isLoading ? (
        // Same shape as loading.tsx and the list it resolves into: borderless
        // one-line 44px rows, not a boxed card with two-line rows.
        <TableSkeleton
          rows={3}
          columns={[
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-20', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadFailure && transactions.length === 0 ? (
        <LoadError title={t('load_failed_title')} onRetry={() => void fetchTransactions(true, true)} />
      ) : mode === 'review' ? (
        <SuggestionReviewList
          items={suggestionItems}
          onConfirm={confirmSuggestions}
          onReject={rejectSuggestions}
          onOpenMatchVoucher={openMatchVoucherDialog}
          onRerunMatching={rerunMatching}
          rerunning={rerunningMatch}
        />
      ) : mode === 'inbox' ? (
        inboxItems.length === 0 ? (
          emptyCardSource && !searchTerm ? (
            // A company card with nothing to book: its rows come from the
            // card statement, so the way forward is importing the next one.
            <EmptyState
              icon={CreditCardIcon}
              title={t('card_empty_title')}
              description={t('card_empty_description')}
              actionLabel={t('card_empty_action')}
              actionHref={`/import?mode=bank&account=${emptyCardSource.id}`}
            />
          ) : searchTerm ? (
            // No hits: one muted line in the list, not a block.
            <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
              <span>{t('no_search_results')}</span>
              <Button variant="link" onClick={() => setSearchTerm('')}>
                {tCommon('clear_search')}
              </Button>
            </div>
          ) : effectiveSourceFilter !== 'all' || (periodBounds && !(noRowsInAnyYear && yearListEmpty)) ? (
            <p className="py-3 text-[13px] text-muted-foreground">
              {effectiveSourceFilter !== 'all' ? t('source_empty') : t('period_empty')}
            </p>
          ) : (
            <InboxZeroState hasTransactions={transactions.length > 0 || skvRows.length > 0} />
          )
        ) : (
          <div>
            {/* Bulkbar (concept): hidden until at least one transaction is
                selected via the hover checkboxes, then it pops in with the
                count and the batch actions. */}
            {/* batchProgress keeps it up while a run animates its booked rows
                out of the selection, so the counter stays to the end. */}
            {(selectedIds.size > 0 || skvSelectedIds.size > 0 || batchProgress) && (
              <div
                {...PAGE_BOTTOM_BAR_PROPS}
                className={FLOATING_BULK_BAR_CLASS}
              >
                {batchProgress ? (
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
                    {t('batch_progress', { done: batchProgress.done, total: batchProgress.total })}
                  </span>
                ) : (
                  <>
                    <span className="whitespace-nowrap">
                      <strong className="font-semibold tabular-nums">
                        {selectedIds.size + skvSelectedIds.size}
                      </strong>{' '}
                      {t('bulkbar_selected', { count: selectedIds.size + skvSelectedIds.size })}
                    </span>
                    {selectedIds.size > 0 && (
                      <>
                        {/* Opens the picker for the selection; nothing is booked on this click. */}
                        <Button onClick={() => setShowBatchSelector(true)} disabled={!canWrite} title={lockedTitle}>
                          {t('batch_book')}
                        </Button>
                        {/* Bulk-book (samlingsverifikation): only when ≥2 selected
                            on the same date + same direction. Disabled state
                            explains why via title. */}
                        <Button
                          variant="outline"
                          onClick={() => setBulkBookOpen(true)}
                          disabled={!canWrite || !bulkBookEligible}
                          title={lockedTitle ?? (!bulkBookEligible ? t('batch_bulk_book_hint') : undefined)}
                        >
                          {t('batch_bulk_book')}
                        </Button>
                        <button
                          type="button"
                          className={cn(QUIET_LINK_CLASS, 'hover:text-destructive')}
                          onClick={handleBatchDelete}
                          disabled={!canWrite}
                          title={lockedTitle}
                        >
                          {t('batch_delete')}
                        </button>
                      </>
                    )}
                    {/* SKV rows book through the skatteverket extension: one
                        summary confirmation, then draft+commit per row. Only
                        the deterministic subset of the selection is bookable;
                        the rest is still ignorable below. */}
                    {skvBookableSelectedRows.length > 0 && (
                      <Button onClick={() => setSkvBulkConfirmOpen(true)} disabled={!canWrite} title={lockedTitle}>
                        {t('batch_skv_book', { count: skvBookableSelectedRows.length })}
                      </Button>
                    )}
                    {/* Ignorera spans both selections (bank + skattekonto):
                        one confirmation, one progress counter, one toast. */}
                    <button type="button" className={QUIET_LINK_CLASS} onClick={handleBatchIgnore} disabled={!canWrite} title={lockedTitle}>
                      {t('batch_ignore')}
                    </button>
                    {(selectedIds.size < selectableInboxIds.length ||
                      skvSelectedIds.size < selectableSkvIds.length) && (
                      <button
                        type="button"
                        className={QUIET_LINK_CLASS}
                        onClick={() => {
                          bankSelection.selectAll()
                          skvSelection.selectAll()
                        }}
                      >
                        {t('batch_select_all', {
                          count: selectableInboxIds.length + selectableSkvIds.length,
                        })}
                      </button>
                    )}
                    <button type="button" className={QUIET_LINK_CLASS} onClick={exitBatchMode}>
                      {t('batch_clear')}
                    </button>
                  </>
                )}
              </div>
            )}

            {/* Negative margin + matching padding: the scroll container runs
                to the panel edges while the columns keep the page padding.
                @container: which columns show, and how long a row's button
                label is, go by the list's own width (list-widths.ts). In the
                narrowest lists a row is its description with the date under
                it, the amount and the button. */}
            <div className="@container overflow-x-auto -mx-4 px-2 md:-mx-6 md:px-4">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={cn(TH_CLASS, 'w-7 !pl-0 !pr-2')} aria-hidden="true"></th>
                    {txColumns.has('date') && (
                      <SortableTh
                        label={t('th_date')}
                        direction={txSort.column === 'date' ? txSort.direction : null}
                        onSort={() => toggleSort('date')}
                        className={cn('!pl-0', COLUMN_SHOWN_CLASS.date)}
                      />
                    )}
                    <th className={cn(TH_CLASS, 'w-full')}>{t('th_description')}</th>
                    {txColumns.has('category') && (
                      <th className={cn(TH_CLASS, COLUMN_SHOWN_CLASS.category)}>{t('th_category')}</th>
                    )}
                    {txColumns.has('account') && (
                      <th className={cn(TH_CLASS, COLUMN_SHOWN_CLASS.account)}>{t('th_account')}</th>
                    )}
                    {txColumns.has('amount') && (
                      <SortableTh
                        label={t('th_amount')}
                        direction={txSort.column === 'amount' ? txSort.direction : null}
                        onSort={() => toggleSort('amount')}
                        className="text-right"
                        align="right"
                      />
                    )}
                    <th className={cn(TH_CLASS, 'text-right !pr-0')}>
                      {t('th_status')}
                      {/* Column visibility, persisted per user. It lives on the
                          table it changes, above the rows' own menus, not in the
                          page toolbar: 2 of 945 page users touched it in 14 days,
                          and Alla and Granska förslag have no optional columns. */}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className={cn('-my-2 ml-2 mr-2 hidden align-middle text-muted-foreground hover:text-foreground', COLUMN_CHOOSER_CLASS[txColumns.size < TX_COLUMNS.length ? 'someHidden' : 'allShown'])}
                            aria-label={t('columns_button')}
                            title={t('columns_button')}
                          >
                            <AdjustmentsHorizontalIcon className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-[12rem]">
                          {TX_COLUMNS.filter((c) => c.optional).map((c) => (
                            <DropdownMenuItem
                              key={c.id}
                              onSelect={(e) => e.preventDefault()}
                              onClick={() => toggleColumn(c.id)}
                            >
                              <CheckIcon className={cn('h-4 w-4', txColumns.has(c.id) ? 'opacity-100' : 'opacity-0')} />
                              {t(c.labelKey)}
                            </DropdownMenuItem>
                          ))}
                          <DropdownMenuItem onClick={() => setColumnsHidden([])}>{t('columns_reset')}</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </th>
                  </tr>
                </thead>
                {/* data-ph-mask: session replay masks every text node under it in one
                    lookup instead of walking up from each cell. */}
                <tbody className="stagger-enter" data-ph-mask="">
                  {inboxOnScreen.map(item =>
                    item.source === 'bank' ? (
                      <TransactionInboxCard
                        key={`bank-${item.data.id}`}
                        transaction={item.data}
                        skvCounterpartDate={bankToSkvHints.get(item.data.id)}
                        isExiting={exitingIds.has(item.data.id)}
                        processingId={processingId}
                        isSelected={selectedIds.has(item.data.id)}
                        isExpanded={expandedTxId === item.data.id}
                        onToggleExpand={(id) =>
                          setExpandedTxId((prev) => (prev === id ? null : id))
                        }
                        entityType={entityType}
                        onCategorize={handleCategorize}
                        onOpenMatchDialog={openMatchDialog}
                        onOpenMatchInvoicePicker={openInvoiceMatchPicker}
                        onOpenSplitMatch={openSplitMatchDialog}
                        onOpenMatchVoucher={openMatchVoucherDialog}
                        onOpenMatchExpense={hasOpenExpenseClaims ? setMatchExpenseTx : undefined}
                        onOpenAttachDocument={openAttachDocumentDialog}
                        onDetachDocument={handleDetachDocument}
                        onOpenCategoryDialog={openCategoryDialog}
                        onDelete={handleDeleteTransaction}
                        onIgnore={handleIgnoreTransaction}
                        onEditTitle={openEditTitleDialog}
                        onMoveCashAccount={openMoveAccountDialog}
                        cashAccounts={cashAccounts}
                        onToggleSelect={toggleBatchSelect}
                        preMigration={preMigrationIds.has(item.data.id)}
                        columns={txColumns}
                        accountLabel={accountLabelFor(item.data)}
                        categoryLabel={categoryLabelFor(item.data)}
                        accountLogo={accountLogoFor(item.data)}
                        proposal={proposalFor(item.data)}
                        onBookProposal={bookProposal}
                        onOpenBookingScreen={bookingScreen ? openRowOnBookingScreen : undefined}
                        salaryRunPeriod={salaryPayoutFor(item.data)?.period ?? null}
                        salaryRunToBook={salaryRunToBookFor(item.data) ?? null}
                        onOpenSalaryRun={openSalaryRun}
                        giroCounterparty={giroCounterpartyFor(item.data)}
                      />
                    ) : (
                      <SkattekontoInboxCard
                        key={`skv-${item.data.id}`}
                        row={item.data}
                        matchSuggestion={item.data.match_suggestion}
                        bookingSuggestion={item.data.booking_suggestion}
                        isExiting={exitingIds.has(item.data.id)}
                        processing={skvBulkSubmitting}
                        selectable={isSkvSelectable(item.data)}
                        isSelected={skvSelectedIds.has(item.data.id)}
                        onToggleSelect={toggleSkvSelect}
                        onBokfor={handleSkvBokfor}
                        onMatch={r => setSkvMatchTarget(r)}
                        onIgnore={handleSkvIgnore}
                        columns={txColumns}
                        accountLabel={tSkvCard('account_label', { account: skvAccount })}
                        accountLogo="/logos/skatteverket_color.svg"
                      />
                    ),
                  )}
                </tbody>
              </table>
            </div>
            <ShowMoreFooter
              shown={inboxShown}
              total={inboxItems.length}
              onMore={() => setInboxShown((count) => count + SHOW_MORE_STEP)}
            />
          </div>
        )
      ) : (
        <TransactionHistoryList
          transactions={historyTransactions}
          skvRows={skvRowsInScope}
          sort={txSort}
          onSort={toggleSort}
          exitingIds={exitingIds}
          searchTerm={searchTerm}
          onClearSearch={() => setSearchTerm('')}
          sourceFilter={effectiveSourceFilter}
          filter={historyFilter}
          onFilterChange={setHistoryFilter}
          onUnignore={(id) => void handleUnignoreTransaction(id)}
          jeUnderlagStatus={jeUnderlagStatus}
          ruleBookedIds={ruleBookedIds}
          onOpenMatchDialog={openMatchDialog}
          onOpenCategoryDialog={openCategoryDialog}
          onOpenBookingScreen={bookingScreen ? openRowOnBookingScreen : undefined}
          onOpenAttachDocument={openAttachDocumentDialog}
          onDetachDocument={handleDetachDocument}
          onOpenMatchVoucher={openMatchVoucherDialog}
          onDelete={handleDeleteTransaction}
          onSkvBokfor={handleSkvBokfor}
          onSkvMatch={r => setSkvMatchTarget(r)}
          hasMore={hasMore}
          isLoadingMore={isLoadingMore}
          loadMoreFailed={loadMoreFailed}
          onLoadMore={loadMoreTransactions}
          onLoadAll={loadAllTransactions}
          isLoadingAll={isLoadingAll}
          giroCounterpartyFor={giroCounterpartyFor}
        />
      )}

      {/* Footer status line (concept): what the current scope hides, the
          bank sync status (silent while healthy) and the way to Konton, where
          each bank account is reconciled. The count of rows to handle
          lives on the segment chip and the sync action in the header split
          button, so neither repeats here. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 text-xs text-muted-foreground">
        {mode === 'inbox' && inboxScope.outsidePeriod > 0 && (
          <span className="tabular-nums">
            {t('period_pending_outside', { count: inboxScope.outsidePeriod })}{' '}
            <button type="button" className={QUIET_LINK_CLASS} onClick={clearPeriodFilter}>
              {t('period_show_all')}
            </button>
          </span>
        )}
        {mode === 'inbox' && inboxScope.hiddenBySource > 0 && (
          <span className="tabular-nums">
            {t('source_pending_hidden', { count: inboxScope.hiddenBySource })}{' '}
            <button
              type="button"
              className={QUIET_LINK_CLASS}
              onClick={() => handleSourceFilterChange('all')}
            >
              {t('source_show_all')}
            </button>
          </span>
        )}
        <BankSyncStatusChip />
        <Link
          href="/accounts"
          className="ml-auto transition-colors duration-150 hover:text-foreground"
        >
          {t('footer_accounts_link')}
        </Link>
      </div>

      {/* Dialogs */}
      {showBatchSelector && (
        <BatchCategorySelector
          open
          onOpenChange={setShowBatchSelector}
          selectedCount={selectedIds.size}
          onSelectCategory={handleBatchCategorize}
          progress={batchProgress}
        />
      )}

      {matchDialogOpen && (
        <InvoiceMatchDialog
          open
          onOpenChange={(open) => {
            // The answer closes the dialog: closed before it, the answer would close the next row's.
            if (isDismissingSuggestion) return
            setMatchDialogOpen(open)
            if (open) return
            setMatchAlreadyBooked(null)
            setMatchOtherPayment(null)
          }}
          transaction={selectedTransaction}
          isConfirming={isConfirmingMatch}
          onConfirm={handleConfirmInvoiceMatch}
          onLinkToExisting={handleLinkToExistingVoucher}
          onSplitAcrossInvoices={handleSplitFromMatchDialog}
          onPickAnother={handlePickAnotherFromMatchDialog}
          onDismissSuggestion={() => void handleDismissSupplierSuggestion()}
          isDismissing={isDismissingSuggestion}
          onBookWithoutMatch={handleBookWithoutMatch}
          alreadyBooked={matchAlreadyBooked && matchAlreadyBooked.transactionId === selectedTransaction?.id ? matchAlreadyBooked : null}
          // Asked about this row on this invoice: another invoice picked for the row is another question.
          otherPayment={
            matchOtherPayment &&
            matchOtherPayment.transactionId === selectedTransaction?.id &&
            matchOtherPayment.supplierInvoiceId === selectedTransaction?.potential_supplier_invoice?.id
              ? matchOtherPayment
              : null
          }
        />
      )}

      {rotRutMatchDialogOpen && (
        <RotRutPayoutMatchDialog
          open
          onOpenChange={setRotRutMatchDialogOpen}
          transaction={selectedTransaction}
          isConfirming={isConfirmingMatch}
          onConfirm={handleConfirmRotRutPayoutMatch}
        />
      )}

      {expensePayoutDialogOpen && (
        <ExpensePayoutMatchDialog
          open
          onOpenChange={setExpensePayoutDialogOpen}
          transaction={selectedTransaction}
          isConfirming={isConfirmingMatch}
          onConfirm={handleConfirmExpensePayoutMatch}
        />
      )}

      {matchExpenseTx && (
        <ExpenseClaimPickerDialog
          open
          onOpenChange={(o) => { if (!o) setMatchExpenseTx(null) }}
          transaction={matchExpenseTx}
          onMatched={handleExpenseClaimsPicked}
          onPossibleDuplicate={askExpensePayoutDuplicate}
        />
      )}

      {matchVoucherTx && (
        <MatchVoucherDialog
          open
          onOpenChange={(o) => { if (!o) setMatchVoucherTx(null) }}
          transaction={matchVoucherTx}
          onLinked={handleVoucherLinked}
          preferredJournalEntryId={matchVoucherSalaryPayout?.journal_entry_id ?? null}
          preferredNote={
            matchVoucherSalaryPayout ? t('salary_run_payout_note', { period: matchVoucherSalaryPayout.period }) : null
          }
        />
      )}

      {splitMatchOpen && (
        <MatchAllocationDialog
          open
          onOpenChange={(o) => {
            setSplitMatchOpen(o)
            if (!o) {
              setSplitMatchTransaction(null)
              setSplitMatchPrefill(null)
            }
          }}
          transaction={splitMatchTransaction}
          initialAllocations={splitMatchPrefill}
          onSuccess={handleSplitMatchSuccess}
        />
      )}

      {bulkBookOpen && (
        <BulkBookDialog
          open
          onOpenChange={setBulkBookOpen}
          transactions={selectedTransactions}
          onSuccess={handleBulkBookSuccess}
        />
      )}

      {bookingDialogOpen && (
        <TransactionBookingDialog
          open
          onOpenChange={(o) => {
            setBookingDialogOpen(o)
            if (!o) {
              setBookingDialogTemplate(null)
              setBookingDialogProposalLines(null)
    setBookingDialogLineDescription(null)
              setBookingDialogAccount(null)
            }
          }}
          transaction={bookingDialogTransaction}
          preselectedTemplate={bookingDialogTemplate}
          proposalLines={bookingDialogProposalLines}
          proposalLineDescription={bookingDialogLineDescription}
          proposalClearingRef={bookingDialogProposalLines ? bookingDialogClearingRef : null}
          preselectedAccount={bookingDialogAccount}
          onBooked={handleTransactionBooked}
          onUnderlagChange={handleUnderlagChanged}
        />
      )}

      {attachDocTx && (
        <TransactionAttachDocumentDialog
          open
          onOpenChange={(o) => {
            if (!o) setAttachDocTx(null)
          }}
          transaction={attachDocTx}
          onAttached={handleDocumentAttached}
          onDetach={handleDetachDocument}
        />
      )}

      {/* Non-modal so the agent sheet and its trigger stay usable while
          picking (useDashShellInert above hand-restores page modality).
          Esc and veil-click still close: the picker holds no user input.
          Clicks in the assistant don't dismiss: data-agent-ui counts as
          inside (see DialogContent). */}
      {/* The picker's props, shared by the anchored popover and the dialog
          (opened without an anchor). */}
      {templatePickerOpen && templatePickerAnchor && (
        <CategoryPopover anchor={templatePickerAnchor} onClose={() => setTemplatePickerOpen(false)}>
          <div className="flex min-w-0 items-center justify-between gap-3 border-b-hairline px-3 py-2 text-xs">
            {templatePickerTransaction && (
              <>
                <span className="min-w-0 truncate" title={templatePickerTransaction.description} data-ph-mask>{templatePickerTransaction.description}</span>
                <span className="shrink-0 font-medium tabular-nums" data-ph-mask>
                  {templatePickerTransaction.amount > 0 ? '+' : ''}{formatCurrency(templatePickerTransaction.amount, templatePickerTransaction.currency)}
                </span>
              </>
            )}
          </div>
          <div className="flex min-h-0 flex-col overflow-hidden">
            <TemplatePicker {...templatePickerProps} dense />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t-hairline bg-background px-3 py-2">
            {templatePickerLinks}
          </div>
        </CategoryPopover>
      )}
      {templatePickerOpen && !templatePickerAnchor && <Dialog open onOpenChange={setTemplatePickerOpen} modal={false}>
        <DialogVeil />
        {/* Width capped at the space left of a docked sheet (--agent-sheet-w
            is docked-only) so the picker never clips off-screen left on
            narrow desktops; sheet closed = the old max-w-lg. */}
        <DialogContent className="max-w-[min(32rem,calc(100vw-var(--agent-sheet-w,0px)))]">
          <DialogHeader>
            <DialogTitle>Bokför transaktion</DialogTitle>
          </DialogHeader>
          {templatePickerTransaction && (
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="truncate text-muted-foreground">{templatePickerTransaction.description}</span>
              <span className="font-medium tabular-nums flex-shrink-0">
                {templatePickerTransaction.amount > 0 ? '+' : ''}{formatCurrency(templatePickerTransaction.amount, templatePickerTransaction.currency)}
              </span>
            </div>
          )}
          {/* Alternate paths as quiet links (concept vact): the templates are
              the main content, not three stacked buttons. */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            {templatePickerLinks}
          </div>
          <TemplatePicker {...templatePickerProps} />
        </DialogContent>
      </Dialog>}

      {invoicePickerOpen && <Dialog
        open
        onOpenChange={(open) => {
          setInvoicePickerOpen(open)
          if (!open) setInvoicePickerTransaction(null)
        }}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('dialog_match_invoice')}</DialogTitle>
          </DialogHeader>
          {invoicePickerTransaction && (
            <>
              <div className="flex items-center justify-between rounded-lg px-3 py-2 text-sm bg-control shadow-raised">
                <span className="truncate text-muted-foreground">{invoicePickerTransaction.description}</span>
                <span className="font-medium tabular-nums flex-shrink-0 ml-3 text-success">
                  +{formatCurrency(invoicePickerTransaction.amount, invoicePickerTransaction.currency)}
                </span>
              </div>
              <InvoicePicker
                transaction={invoicePickerTransaction}
                onSelect={handleSelectInvoiceFromPicker}
                onSelectSeveral={handleSelectSeveralFromPicker}
                onSelectRotRutPayout={handleSelectRotRutPayoutFromPicker}
              />
            </>
          )}
        </DialogContent>
      </Dialog>}

      {supplierInvoicePickerOpen && <Dialog
        open
        onOpenChange={(open) => {
          setSupplierInvoicePickerOpen(open)
          if (!open) setSupplierInvoicePickerTransaction(null)
        }}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('dialog_pick_supplier_invoice')}</DialogTitle>
          </DialogHeader>
          {supplierInvoicePickerTransaction && (
            <>
              <div className="flex items-center justify-between rounded-lg px-3 py-2 text-sm bg-control shadow-raised">
                <span className="truncate text-muted-foreground">{supplierInvoicePickerTransaction.description}</span>
                <span className="font-medium tabular-nums flex-shrink-0 ml-3">
                  {formatCurrency(supplierInvoicePickerTransaction.amount, supplierInvoicePickerTransaction.currency)}
                </span>
              </div>
              <InvoicePicker
                kind="supplier"
                transaction={supplierInvoicePickerTransaction}
                onSelect={handleSelectSupplierInvoiceFromPicker}
                onSelectSeveral={handleSelectSeveralFromPicker}
              />
            </>
          )}
        </DialogContent>
      </Dialog>}

      {quickReviewOpen && (
        <QuickReviewDialog
          // One key per shape of review, not per row, so a review reopened
          // on another booking (the assistant's pick) starts from it.
          key={quickReview ? `${quickReview.transaction.id}:${quickReview.proposal.template_id}:${quickReview.proposal.booking.kind}` : 'none'}
          open
          onOpenChange={setQuickReviewOpen}
          transaction={quickReview?.transaction ?? null}
          proposal={quickReview!.proposal}
          picked={quickReview?.picked ?? false}
          entityType={entityType as EntityType}
          onConfirm={handleQuickReviewConfirm}
          onChangeTemplate={handleChangeTemplate}
          carriedUnderlag={quickReview?.underlag ?? null}
          assistantRead={quickReview ? (assistantReadsRef.current[quickReview.transaction.id] ?? null) : null}
          onEditLines={handleEditProposedLines}
          onUnderlagChange={handleUnderlagChanged}
          onProposalChange={handleReviewProposalChange}
          activateOnBooking={quickReview ? activationFor(reviewChoices, quickReview.transaction.id, quickReview.proposal) : null}
          paidOutSales={quickReview ? (templateSuggestions[quickReview.transaction.id] ?? []).some((p) => p.source === 'clearing') : false}
        />
      )}

      {/* ?new opens the drawer: the Pengar area's create button links here. */}
      {/* A viewer cannot create: the top bar's button is locked for them, and the
          ?new link (the area sidebar's create row) opens nothing either. */}
      <OpenOnParam
        param="new"
        onOpen={() => {
          if (canWrite) setIsDialogOpen(true)
        }}
      />
      {/* A manual transaction is created in a drawer over the list (V7
          creation forms); the title is the create button's label. */}
      {isDialogOpen && (
        <CreateDrawer
          open
          onOpenChange={setIsDialogOpen}
          title={t('action_new_transaction')}
          formId="create-transaction-form"
          submitLabel={t('create_submit')}
          submitting={isCreating}
        >
          <TransactionForm onSubmit={handleCreateTransaction} isLoading={isCreating} formId="create-transaction-form" />
        </CreateDrawer>
      )}

      <DestructiveConfirmDialog {...confirmDialogProps} />

      {editTitleTarget && (
        <EditTransactionTitleDialog
          open
          onOpenChange={(v) => {
            if (!v) setEditTitleTarget(null)
          }}
          currentTitle={editTitleTarget.description ?? ''}
          originalTitle={editTitleTarget.original_description ?? null}
          onSave={handleSaveTitle}
        />
      )}

      {moveAccountTarget && (
        <MoveTransactionCashAccountDialog
          open
          onOpenChange={(v) => {
            if (!v) setMoveAccountTarget(null)
          }}
          cashAccounts={cashAccounts}
          currentCashAccountId={moveAccountTarget.cash_account_id}
          currency={moveAccountTarget.currency}
          onMove={handleMoveCashAccount}
        />
      )}

      {sourceFilter === 'skatteverket' && (
        <SkattekontoPaymentDialogs
          dialogs={skvPaymentDialogs}
          due={skvPayment.due}
          ocr={skvPayment.ocr}
          onDone={skvPayment.reload}
        />
      )}

      {skvMatchTarget && (
        <SkattekontoMatchDialog
          row={skvMatchTarget}
          open
          onClose={() => setSkvMatchTarget(null)}
          onMatched={handleSkvMatched}
          skattekontoAccount={skvAccount}
        />
      )}

      {skvBookTarget && (
        <SkattekontoBookDialog
          row={skvBookTarget}
          skattekontoAccount={skvAccount}
          open
          onOpenChange={(o) => {
            if (!o) setSkvBookTarget(null)
          }}
          onBooked={handleSkvBooked}
          onMatch={() => {
            setSkvMatchTarget(skvBookTarget)
            setSkvBookTarget(null)
          }}
          onLinked={handleSkvLinked}
        />
      )}

      {skvLinkAllOpen && (
        <SkattekontoLinkProposalsDialog
          open
          onOpenChange={(o) => {
            if (!o) setSkvLinkAllOpen(false)
          }}
          onLinked={handleSkvLinked}
          skattekontoAccount={skvAccount}
        />
      )}

      {skvBulkConfirmOpen && (
        <SkattekontoBulkBookDialog
          rows={skvBookableSelectedRows}
          isSubmitting={skvBulkSubmitting}
          onOpenChange={setSkvBulkConfirmOpen}
          onConfirm={handleSkvBulkConfirm}
        />
      )}

      {/* Prong B: match-against-supplier-invoice suggestion */}
      {siMatchSuggestion && (
        <SupplierInvoiceMatchSuggestionDialog
          transactionId={siMatchSuggestion.transactionId}
          candidates={siMatchSuggestion.candidates}
          onMatched={(supplierInvoiceId, journalEntryId) =>
            handleSuggestedSupplierInvoiceMatched(siMatchSuggestion.transactionId, supplierInvoiceId, journalEntryId)
          }
          onCancel={() => setSiMatchSuggestion(null)}
          onBookAnyway={async () => {
            const retry = siMatchSuggestion.retry
            setSiMatchSuggestion(null)
            await retry()
          }}
        />
      )}

      {/* Prong B (customer side): match-against-customer-invoice suggestion */}
      {ciMatchSuggestion && <Dialog
        open
        onOpenChange={(open) => {
          if (!open) setCiMatchSuggestion(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('dialog_match_customer_invoice')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Det finns en obetald kundfaktura med samma belopp från samma kund. Matcha mot fakturan
              i stället för att bokföra direkt mot kundfordringskontot, annars skapas ett dubblerat verifikat som måste stornas (BFL 5 kap 5 §).
            </p>
            <div className="space-y-2 rounded-lg p-3 bg-control shadow-raised">
              {ciMatchSuggestion?.candidates.map((c) => (
                <div key={c.invoice_id} className="flex items-center justify-between gap-3 text-sm">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">
                        {c.customer_name || 'Kund'} · {c.invoice_number ?? '-'}
                      </span>
                      {c.match_reason === 'ocr_exact' && (
                        <span className="text-xs text-muted-foreground">{t('badge_exact_ocr')}</span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {formatDate(c.invoice_date)} · kvar {formatCurrency(c.remaining_amount, c.currency)}
                    </div>
                  </div>
                  <Button
                    onClick={() => handleMatchSuggestedInvoice(ciMatchSuggestion.transactionId, c.invoice_id)}
                    disabled={ciMatchProcessing}
                  >
                    Matcha
                  </Button>
                </div>
              ))}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setCiMatchSuggestion(null)}>
                Avbryt
              </Button>
              <Button
                variant="outline"
                onClick={async () => {
                  const retry = ciMatchSuggestion?.retry
                  setCiMatchSuggestion(null)
                  if (retry) await retry()
                }}
                disabled={ciMatchProcessing}
              >
                Bokför på kundfordringar ändå
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>}

      {filedVatConfirm && <VoucherWarningsDialog
        warnings={filedVatConfirm.warnings}
        processing={false}
        cancelLabel={tCommon('cancel')}
        onCancel={() => answerBookingQuestion(false)}
        onConfirm={() => answerBookingQuestion(true)}
      />}

      {batchFiledVatAsk && <VoucherWarningsDialog
        warnings={batchFiledVatAsk.warnings}
        processing={false}
        intro={t('batch_filed_vat_intro', { count: batchFiledVatAsk.count })}
        cancelLabel={tCommon('cancel')}
        onCancel={() => answerBatchFiledVat(false)}
        onConfirm={() => answerBatchFiledVat(true)}
      />}

      {duplicateWarning && <DuplicateBookingDialog
        candidate={duplicateWarning.candidate}
        processing={duplicateProcessing}
        onCancel={() => setDuplicateWarning(null)}
        // Paid by the verifikat: no row suggests the person's utlägg, or the begäran, any more.
        claims={duplicateWarning.claims && {
          kind: duplicateWarning.claims.kind,
          ids: duplicateWarning.claims.ids,
          onLinked: () => {
            const paid = duplicateWarning.claims
            if (paid?.kind === 'rot_rut') return dropRotRutSuggestions(paid.ids)
            setTransactions((prev) =>
              prev.map((tx) => (tx.potential_expense_payout?.key === paid?.personKey ? { ...tx, potential_expense_payout: undefined } : tx)),
            )
          },
        }}
        // Ledger-only candidate (transaction_id null, e.g. a verifikat from an
        // SIE import): the primary action links the bank line to the existing
        // voucher instead of double-booking it. Success refreshes the same
        // state a MatchVoucherDialog link does.
        matchTransaction={
          transactions.find((tx) => tx.id === duplicateWarning.transactionId) ?? {
            id: duplicateWarning.transactionId,
          }
        }
        onMatched={(transactionId, journalEntryId, voucherLabel) => {
          setDuplicateWarning(null)
          handleVoucherLinked(transactionId, journalEntryId, voucherLabel)
        }}
        // Sibling candidate resolved as a duplicate import: the dialog already
        // ran POST /ignore; this is the same success tail as
        // handleIgnoreTransaction (which additionally owns a pre-confirm the
        // dialog context replaces).
        onIgnored={(transactionId) => {
          setDuplicateWarning(null)
          const ignoredTx = transactions.find((t) => t.id === transactionId)
          setExitingIds((prev) => new Set(prev).add(transactionId))
          setTimeout(() => {
            setTransactions((prev) =>
              prev.map((t) => (t.id === transactionId ? { ...t, is_ignored: true } : t))
            )
            setExitingIds((prev) => {
              const next = new Set(prev)
              next.delete(transactionId)
              return next
            })
          }, 350)
          toast({
            title: 'Transaktionen ignorerad',
            description: ignoredTx
              ? `${ignoredTx.description}, ${formatCurrency(ignoredTx.amount, ignoredTx.currency)}`
              : undefined,
            action: (
              <ToastAction altText="Ångra ignorera" onClick={() => void handleUnignoreTransaction(transactionId)}>
                Ångra
              </ToastAction>
            ),
          })
        }}
        onBookAnyway={async () => {
          const retry = duplicateWarning?.retry
          setDuplicateProcessing(true)
          try {
            setDuplicateWarning(null)
            if (retry) await retry()
          } finally {
            setDuplicateProcessing(false)
          }
        }}
      />}

      {/* The batch answer to the same guard: one dialog for every flagged row
          in the selection, instead of N dialogs fighting over one slot. Both
          answers resolve the promise handleBatchCategorize is awaiting, so the
          batch reports its outcome once either way. */}
      {batchDuplicateRows && <BatchDuplicateDialog
        rows={batchDuplicateRows}
        onCancel={() => answerBatchDuplicates(false)}
        onBookAll={() => answerBatchDuplicates(true)}
      />}

    </div>
  )
}
