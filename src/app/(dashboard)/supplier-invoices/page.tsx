'use client'

import { Fragment, useMemo, useState, useEffect, useRef } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { groupRows } from '@/lib/lists/group-rows'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { fetchPayeeAlertMarkers, type PayeeAlertMarker } from '@/components/payments/payee-change-client'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { PageHeaderBelow } from '@/components/ui/page-header'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { Checkbox } from '@/components/ui/checkbox'
import { IntentLink } from '@/components/ui/intent-link'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { DataListEmpty } from '@/components/ui/data-list'
import { FiscalYearEmpty, useEmptyYearOffer } from '@/components/common/FiscalYearEmpty'
import {
  TH_CLASS,
  TD_CLASS,
  RowSelectCheckbox,
  HOVER_REVEAL_CLASS,
  SortableTh,
  SHOW_MORE_STEP,
  ShowMoreFooter,
} from '@/components/ui/dry-table'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { ContextPicker } from '@/components/common/ContextPicker'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  AdjustmentsHorizontalIcon,
  CheckIcon,
  ChevronDownIcon,
  DocumentArrowUpIcon,
  DocumentTextIcon,
  LockClosedIcon,
  PlusIcon,
} from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate, formatRowAmount, intlDateLocale } from '@/lib/utils'
import { supplierInvoiceDisplayFigures } from '@/lib/bookkeeping/supplier-invoice-display-figures'
import {
  canApproveSupplierInvoice,
  canMarkSupplierInvoiceBankEntered,
  companyAttestsSupplierInvoices,
} from '@/lib/supplier-invoices/lifecycle'
import {
  isAttestedInList,
  isAwaitingAttestInList,
  isOutstandingInList,
  isToPayInList,
  DEFAULT_SUPPLIER_INVOICE_LIST_TAB,
  listTabFromParam,
  listTabsForCompany,
  rowsInYear,
  type SupplierInvoiceListTab as ListTab,
} from '@/lib/supplier-invoices/list-tabs'
import { supplierInvoiceMatchesSearch } from '@/lib/supplier-invoices/list-search'
import { selectionTotals } from '@/lib/supplier-invoices/selection-totals'
import {
  SUPPLIER_INVOICE_LIST_SORT_COLUMNS,
  sortSupplierInvoiceList,
  type SupplierInvoiceListSort,
  type SupplierInvoiceListSortColumn,
} from '@/lib/supplier-invoices/supplier-invoice-list-sort'
import {
  SUPPLIER_INVOICE_OPTIONAL_COLUMNS,
  resolveSupplierInvoiceColumns,
  toggleSupplierInvoiceColumn,
  type SupplierInvoiceOptionalColumnId,
} from '@/lib/supplier-invoices/list-columns'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState } from '@/lib/ui-state/client'
import { listContextKey, writeListContext } from '@/lib/navigation/list-context'
import { listSortKeys, readListSearch, readListSort } from '@/lib/navigation/list-view-query'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { isRecordPath, lastReadKey } from '@/lib/lists/last-read'
import {
  SUPPLIER_INVOICE_RECORD_BASE,
  supplierInvoiceListLastRead,
  type SupplierInvoiceListLastRead,
  type SupplierInvoiceListRow,
} from '@/lib/supplier-invoices/supplier-invoice-list-last-read'
import { useCompanyOptional, useInboxHref } from '@/contexts/CompanyContext'
import type { SupplierInvoice } from '@/types'
import { useCompanySettings } from '@/components/settings/useSettings'
import { fetchPaymentsAvailability, type CompanyVerification } from '@/components/payments/payments-client'
import { PaymentsVerificationLine } from '@/components/payments/PaymentsVerificationLine'
import { SupplierInboxAddress } from '@/components/supplier-invoices/SupplierInboxAddress'
import { useAttestPolicyOn } from '@/components/supplier-invoices/use-attest-policy-on'
import { PaymentStateChips } from '@/components/supplier-invoices/PaymentStateLabel'
import { useSupplierInvoicePaymentFacts } from '@/components/supplier-invoices/use-payment-facts'
import { supplierInvoicePaymentState, supplierInvoicePaymentStateNeedsProof } from '@/lib/supplier-invoices/payment-state'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  attestWaitCount,
  listAttestLine,
  listTabCarriesAttestMark,
  type ListAttest,
} from '@/lib/supplier-invoices/list-attest-line'
import { shortDate } from '@/lib/inkorg/dates'
import { ReskontraTieSentence, useReskontraTie } from '@/components/reports/ReskontraTie'
import { UnderlagHoverPreview } from '@/components/documents/UnderlagHoverPreview'
import { openPaymentMarker, takesNoNewPayment } from '@/lib/supplier-invoices/stages'

const NewSupplierInvoiceDialog = dynamic(
  () => import('@/components/supplier-invoices/NewSupplierInvoiceDialog'),
  { loading: DialogLoadingSkeleton },
)

// Självfakturor att utfärda (#4105): only a company whose billing system
// saves self-billing drafts has any, so it stays out of the first load.
const SelfBillingDraftsSection = dynamic(() =>
  import('@/components/supplier-invoices/SelfBillingDraftsSection').then((m) => m.SelfBillingDraftsSection),
)

const PaymentFileDialog = dynamic(
  () => import('@/components/supplier-invoices/PaymentFileDialog'),
  { loading: DialogLoadingSkeleton },
)

// Betala via banken (connections plan, milestone 1): shown only for companies
// where bank payments are switched on (GET /api/payments/availability).
const ProviderHandoffDialog = dynamic(
  () => import('@/components/supplier-invoices/ProviderHandoffDialog'),
  { ssr: false },
)
const PayViaBankDialog = dynamic(
  () => import('@/components/payments/PayViaBankDialog'),
  { loading: DialogLoadingSkeleton },
)

// Rough client-side gate for the payment-file bulk selection: the statuses
// mark-paid accepts, SEK only (another currency too where payments abroad
// are open: Betala via banken pays it, the file skips it), something left to
// pay, not a credit note, not debited by the supplier itself (crm#1463). The
// preview re-evaluates server-side (payee, OCR, active batches), so this only
// decides which rows get a checkbox.
function isBatchSelectable(inv: SupplierInvoice, abroad = false): boolean {
  return (
    ['registered', 'approved', 'partially_paid', 'overdue'].includes(inv.status) &&
    !inv.is_credit_note &&
    !inv.auto_debit &&
    (inv.currency === 'SEK' || abroad) &&
    inv.remaining_amount > 0.005
  )
}

/** A list row: the invoice, its supplier, the payment instruction that already covers it and its attest (GET /api/supplier-invoices?attest=1). */
type ListInvoice = SupplierInvoiceListRow

/**
 * The attest mark: an amber dot, on the Registrerade segment and before a
 * row's "Väntar på" so the eye matches them. Decorative: the words beside it
 * carry the meaning.
 */
function AttestMark() {
  return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />
}

// The toolbar shows the working views as segments, Att hantera first: the
// list opens on what is left to handle (crm#2249). Alla, Attesterade and
// Betalda sit behind the Status picker, so the finished invoices are one
// choice away. Which of them a company is offered is listTabsForCompany.
const SEGMENT_TABS: readonly ListTab[] = ['outstanding', 'registered', 'to_pay', 'in_payment']

// Which rows each view lists; the segments' counts read the same rules.
// "Att betala" is what waits to be paid (lib/supplier-invoices/to-pay.ts):
// registered invoices are booked as debt (2440) and the payment file pays
// them, so they belong here, unless the attest policy holds them back.
// "I betalning" is what is already set up for payment.
const TAB_FILTER: Record<ListTab, (inv: ListInvoice) => boolean> = {
  // Not settled, whatever step it waits at (lib/supplier-invoices/list-tabs.ts).
  outstanding: isOutstandingInList,
  all: () => true,
  // Not attested yet, overdue ones included.
  registered: isAwaitingAttestInList,
  // Attested, past its due date or not (stored as 'overdue' then).
  approved: isAttestedInList,
  to_pay: isToPayInList,
  in_payment: (inv) => openPaymentMarker(inv) !== null,
  paid: (inv) => inv.status === 'paid',
}

const TAB_LABEL_KEYS: Record<ListTab, string> = {
  outstanding: 'tab_outstanding',
  all: 'tab_all',
  registered: 'tab_registered',
  approved: 'tab_approved',
  to_pay: 'tab_to_pay',
  in_payment: 'tab_in_payment',
  paid: 'tab_paid',
}

// Same shape as the invoices list header (app/(dashboard)/invoices/page.tsx).
// Like the verifikat list (and unlike /invoices, which starts unsorted), this
// list has a meaningful default order (förfallodatum stigande from the API),
// so the click cycle is tri-state: asc → desc → back to the default.
// Row grouping (same pattern as the customer invoice list): 'none' (the flat
// list) is the default; the other modes are opt-in via ?group=, and 'status'
// reproduces the payment-queue sections.
/** Mirrors PAYABLE_STATUSES in lib/invoices/bulk-reconcile-supplier-vouchers.ts:
 *  a partially paid invoice still belongs in the payment queue. */
const AWAITING_PAYMENT_STATUSES = ['registered', 'approved', 'overdue', 'partially_paid']
const isAwaitingPayment = (status: string | null | undefined) =>
  !!status && AWAITING_PAYMENT_STATUSES.includes(status)
const STATUS_SECTION_ORDER = ['awaiting', 'settled'] as const
/** Sentinel bucket for rows with no supplier or no date. */
const UNKNOWN_GROUP_KEY = 'unknown'
const GROUP_MODES = ['status', 'supplier', 'month', 'none'] as const
type GroupMode = (typeof GROUP_MODES)[number]
const GROUP_LABEL_KEYS: Record<GroupMode, string> = {
  status: 'group_status',
  supplier: 'group_supplier',
  month: 'group_month',
  none: 'group_none',
}

// The list's own width (its @container) from which the extra columns
// (lib/supplier-invoices/list-columns.ts) have room beside the six: below it
// neither they nor the chooser show, so a laptop keeps the list it has (the
// column budget above the table). The list's width, not the window's, so the
// docked assistant or a hidden area menu count. Measured in Firefox with all
// three on, a 20-digit OCR and the widest amounts: the six and the three take
// about 1010px without Leverantör, and 1260px leaves it 250px, a long
// supplier name in full. At 1536px wide with the area menu shown the list is
// about 1080px: Leverantör shrank to its header and the row's last cell was
// cut at the edge.
const EXTRA_COLUMN_CLASS = 'hidden @min-[1260px]:table-cell'
const EXTRA_COLUMN_CHOOSER_CLASS = 'hidden @min-[1260px]:inline-flex'
/** For what an extra column replaces where it shows. */
const WHERE_EXTRA_COLUMNS_SHOW_HIDDEN_CLASS = '@min-[1260px]:hidden'

export default function SupplierInvoicesPage() {
  const t = useTranslations('supplier_invoices')
  const tHandoff = useTranslations('provider_handoff')
  const tCommon = useTranslations('common')
  const tFiscalYear = useTranslations('fiscal_year')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const router = useRouter()
  const searchParams = useSearchParams()
  const company = useCompanyOptional()?.company ?? null
  // The company's own inbox address, where an inbox conversion returns to.
  const inboxPageHref = useInboxHref()
  // The list as it stood when it was left for one of its invoices, for the
  // same company, while nothing has changed since
  // (lib/supplier-invoices/supplier-invoice-list-last-read.ts): its rows and
  // markers are the state the list opens with, and the first read reconciles
  // behind them instead of from a skeleton. Used once: the mount clears it.
  const [lastRead] = useState(() => (company ? supplierInvoiceListLastRead.get(lastReadKey(company.id)) : null))
  useEffect(() => {
    supplierInvoiceListLastRead.clear()
  }, [])
  const [invoices, setInvoices] = useState<ListInvoice[]>(() => lastRead?.invoices ?? [])
  const [isLoading, setIsLoading] = useState(lastRead === null)
  // The last read failed. With no rows on screen the list says so in place
  // of them; rows already on screen stay, with one line above them.
  const [loadFailed, setLoadFailed] = useState(false)
  // The open invoices are on screen and the settled history is still on its
  // way (fetchInvoices): Betalda waits for it, Alla says it is coming.
  const [historyPending, setHistoryPending] = useState(false)
  // The whole register has landed at least once. Until it has (still on its
  // way, or its read failed with only the open invoices on screen), a search
  // claims nothing about the settled ones: no hidden-hits count, no "no
  // match".
  const [wholeRegisterLoaded, setWholeRegisterLoaded] = useState(lastRead !== null)
  const loadSeq = useRef(0)
  // The whole register on screen is a complete read with none on its way:
  // false from the start of a read until the whole register lands. Only then
  // is the list kept on the way to one of its invoices (supplierInvoiceListLastRead).
  const wholeReadOnScreen = useRef(lastRead !== null)
  // ?tab= opens a status tab directly: the Att göra row and the byrå client
  // list link to Att betala (to_pay) and the attest queue (registered).
  // Without one the list opens on Att hantera.
  const [chosenTab, setChosenTab] = useState<ListTab>(() => listTabFromParam(searchParams.get('tab')))
  // The flow (UI v2 PR 6) lives on each invoice as a strip; the list keeps
  // the status picker (product call 2026-09-07: a bar of stages over two
  // invoices was chrome, not information).
  const { settings: companySettings } = useCompanySettings()
  // Only faktureringsmetoden with the attest policy on attests
  // (companyAttestsSupplierInvoices): everywhere else 'registered' is the
  // normal open state, so the row reads "Att betala" instead of the attest
  // chip and offers no Attestera.
  const attestPolicyOn = useAttestPolicyOn()
  const attests = companyAttestsSupplierInvoices(companySettings?.accounting_method, attestPolicyOn)
  // Registrerade and Attesterade are offered only where attest is a step.
  const { tab: activeTab, tabs } = listTabsForCompany(chosenTab, attestPolicyOn === undefined ? undefined : attests)
  const segmentTabs = SEGMENT_TABS.filter((tab) => tabs.includes(tab))
  const pickerTabs = tabs.filter((tab) => !SEGMENT_TABS.includes(tab))
  // The register against 2440, in the top bar: read once the list is on
  // screen, and nothing shows until it has arrived (lib/reports/reskontra-tie.ts).
  const { tie: reskontraTie, expected: reskontraExpected } = useReskontraTie('supplier', {
    enabled: !isLoading,
    accountingMethod: companySettings ? (companySettings.accounting_method ?? null) : undefined,
  })
  const reskontraLine = reskontraTie ? <ReskontraTieSentence tie={reskontraTie} ledger="supplier" /> : null
  // The search and the sort open from the address as the tab does
  // (lib/navigation/list-view-query.ts), so Back from an invoice, its link
  // back here and a reload show the list as it was. Read once, on mount;
  // from then on the state is the view and the address follows it (listHref).
  const [searchTerm, setSearchTerm] = useState(() => readListSearch(searchParams))
  // The list draws its first 100 rows and more on request, as the invoice
  // list does. It drew every row: 8 500 for the largest register in
  // production, each with its links, chips and checkboxes, on every render
  // and every keystroke in the search. Counts, select-all and the detail
  // pager still cover the whole filtered list.
  const [visibleCount, setVisibleCount] = useState(SHOW_MORE_STEP)
  const resetPaging = () => setVisibleCount(SHOW_MORE_STEP)
  // null = the API's default order (förfallodatum stigande).
  const [sort, setSort] = useState<SupplierInvoiceListSort | null>(() =>
    readListSort(searchParams, SUPPLIER_INVOICE_LIST_SORT_COLUMNS),
  )
  // The extra columns this person switched on, stored on the person
  // (ui_state.si_columns), so the choice follows them to every company.
  const { uiState } = useUiState()
  const [shownColumnIds, setShownColumnIds] = useState<string[] | null>(null)
  const extraColumns = useMemo(
    () => resolveSupplierInvoiceColumns({ shown: shownColumnIds ?? uiState?.si_columns?.shown }),
    [shownColumnIds, uiState?.si_columns?.shown],
  )
  const toggleExtraColumn = (id: SupplierInvoiceOptionalColumnId) => {
    const next = toggleSupplierInvoiceColumn(extraColumns, id)
    // A column taken away takes its sort with it: the list never stays
    // ordered by a column nobody can see.
    if (sort?.column === id && !next.includes(id)) setSort(null)
    setShownColumnIds(next)
    persistUiState({ si_columns: { shown: next } })
  }
  // Grouping sits behind a gear at the right and Betalfiler is in the nav,
  // so the toolbar is the status chip, the search and the year.
  const [groupMode, setGroupMode] = useState<GroupMode>(() => {
    const param = searchParams.get('group')
    return param && GROUP_MODES.includes(param as never) ? (param as GroupMode) : 'none'
  })
  // The address follows the view with the History API, the way the verifikat
  // list does it: no navigation and no server render per search, tab or sort.
  // Each default owns the address without its key; ?new=, ?inbox_item_id=
  // and ?supplier= (the register dialog) stay as they are, and the view's own
  // address (listHref) never holds them.
  const { href: listHref, flush: flushListAddress } = useListViewAddress('/supplier-invoices', {
    tab: activeTab === DEFAULT_SUPPLIER_INVOICE_LIST_TAB ? null : activeTab,
    group: groupMode === 'none' ? null : groupMode,
    q: searchTerm,
    ...listSortKeys(sort),
  })
  // Fiscal-year scope (convention 8): null = all years.
  // The year is app-wide context (the sidebar); "all years" lists everything.
  const { period: fyPeriod, followPeriodId } = useFiscalScope()
  const emptyYear = useEmptyYearOffer(fyPeriod?.id ?? null)
  // A new tab, search or year starts the list from its first rows again.
  const changeTab = (tab: ListTab) => {
    setChosenTab(tab)
    resetPaging()
  }
  const changeSearch = (term: string) => {
    setSearchTerm(term)
    resetPaging()
  }
  // The year is chosen in the sidebar, not on this page, so the reset follows
  // the scope: state adjusted during render, no effect and no extra paint.
  const fyScopeId = fyPeriod?.id ?? null
  const [pagedFyScopeId, setPagedFyScopeId] = useState<string | null>(fyScopeId)
  if (pagedFyScopeId !== fyScopeId) {
    setPagedFyScopeId(fyScopeId)
    resetPaging()
  }
  const [approvingId, setApprovingId] = useState<string | null>(null)
  // "Inlagd i banken" (#2220) in flight for one row: the bock disables while
  // the server confirms, so a double click cannot flip it twice.
  const [bankEnteringId, setBankEnteringId] = useState<string | null>(null)
  // A failed approval or bank tick says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // Payment-file bulk selection. Radix' onCheckedChange carries no mouse
  // event: the preceding click records whether shift was held, for range
  // selection.
  const shiftHeld = useRef(false)
  const [showPaymentDialog, setShowPaymentDialog] = useState(false)
  const [showPayViaBankDialog, setShowPayViaBankDialog] = useState(false)
  // Whether this company can pay through the bank: read once per page load;
  // false (the default) hides every bank-payment control, so companies outside
  // the pilot see the list exactly as before.
  const [bankPaymentsAvailable, setBankPaymentsAvailable] = useState(false)
  // Connected payment providers that take supplier invoices; none on most companies, which then see nothing of it.
  const [paymentProviders, setPaymentProviders] = useState<Array<{ connection_id: string; name: string }>>([])
  const [handoffProvider, setHandoffProvider] = useState<{ connection_id: string; name: string } | null>(null)
  // The invoices as they were picked when the dialog opened: a refresh behind it never changes what is sent.
  const [handoffIds, setHandoffIds] = useState<string[]>([])
  // Payments abroad open for the company (availability cross_border): an invoice in another currency gets a checkbox.
  const [abroadPaymentsAvailable, setAbroadPaymentsAvailable] = useState(false)
  // The company's verification, when it stands between the company and a
  // bank payment (readiness verification_needed or _pending): one line in
  // the bulk bar beside the payment buttons, with the step that starts it.
  const [verificationInTheWay, setVerificationInTheWay] = useState<CompanyVerification | null>(null)

  // The "Registrera leverantörsfaktura" modal is driven by the URL (?new=1,
  // optionally with inbox_item_id for the invoice-inbox conversion flow) so
  // every entry point (the header button, the empty state, the command
  // palette, and the legacy /supplier-invoices/new redirect) opens the same
  // dialog, and the browser back button closes it.
  // A viewer registers nothing, so the link opens nothing for one (use-can-write.ts).
  const showNewInvoice = canWrite && searchParams.has('new')
  const inboxItemId = searchParams.get('inbox_item_id')
  // ?supplier= (a supplier card's Ny faktura) opens the dialog with that
  // supplier chosen. The form only selects it from the company's own supplier
  // list; an inbox item's reading decides the supplier itself. Like ?new=,
  // it is the dialog's and never the list view's: closeNewInvoice drops it
  // and a registration replaces the dialog's address, so Back never reopens
  // the dialog with it.
  const initialSupplierId = inboxItemId ? null : searchParams.get('supplier')
  const closeNewInvoice = () => router.replace('/supplier-invoices', { scroll: false })
  const openNewInvoice = () => router.push('/supplier-invoices?new=1', { scroll: false })

  async function fetchInvoices() {
    const seq = ++loadSeq.current
    const isCurrent = () => seq === loadSeq.current
    // Skeleton takeover only while nothing is on screen: refetches after an
    // action (register, betalfil, approve fallback) reconcile BEHIND the
    // rendered table instead of collapsing it to 4 skeleton stubs and
    // replaying the entrance animation.
    const firstLoad = invoices.length === 0
    if (firstLoad) setIsLoading(true)
    wholeReadOnScreen.current = false
    const readList = async (status: 'unsettled' | 'all') => {
      const res = await fetch(`/api/supplier-invoices?status=${status}&attest=1`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { data } = await res.json()
      return (data || []) as ListInvoice[]
    }
    // A register of thousands of paid invoices took seconds to read before
    // anything showed. The open invoices (every tab but Betalda, and every
    // count) are read beside it and paint first; the whole register replaces
    // them when it lands. Only on a first load, and only with rows to show:
    // an empty first answer must never read as "Inga fakturor".
    let wholeLanded = false
    const whole = readList('all')
    if (firstLoad) {
      readList('unsettled')
        .then((open) => {
          if (!isCurrent() || wholeLanded || open.length === 0) return
          setInvoices(open)
          setHistoryPending(true)
          setLoadFailed(false)
          setIsLoading(false)
        })
        .catch(() => {
          // The whole register below decides what the page shows.
        })
    }
    try {
      const data = await whole
      wholeLanded = true
      if (!isCurrent()) return
      wholeReadOnScreen.current = true
      setInvoices(data)
      setWholeRegisterLoaded(true)
      setLoadFailed(false)
    } catch {
      // Without this, a failed fetch either stuck the skeleton forever or
      // silently rendered the empty state as if the invoices were gone.
      if (isCurrent()) setLoadFailed(true)
    } finally {
      if (isCurrent()) {
        setHistoryPending(false)
        setIsLoading(false)
      }
    }
  }

  // Invoices whose stated bank details hold their payment back: a marker per
  // row (lib/payments/payee-alerts.ts). Marker data only: the list renders without it.
  const [payeeMarkers, setPayeeMarkers] = useState<Map<string, PayeeAlertMarker>>(() => lastRead?.payeeMarkers ?? new Map())
  async function fetchPayeeMarkers() {
    try {
      setPayeeMarkers(await fetchPayeeAlertMarkers())
    } catch {
      // The list stays functional without it.
    }
  }

  useEffect(() => {
    fetchInvoices()
    fetchPayeeMarkers()
    // Mount-only fetch (same pattern as /invoices): fetchInvoices reads state
    // only to decide skeleton vs background refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Mirrors the old standalone page's post-create navigation: inbox
  // conversions land back in the inbox, a created invoice opens its detail
  // page, and flows that end here (e.g. private expense) close the modal and
  // refresh the list in place.
  const handleCreated = (invoiceId?: string) => {
    if (inboxItemId) {
      router.push(inboxPageHref)
      return
    }
    if (invoiceId) {
      // The rows on screen do not hold the invoice just registered, so they
      // are not kept for the way back from it (lib/lists/last-read.ts).
      wholeReadOnScreen.current = false
      // In place of the dialog's address (?new=, ?supplier=): Back from the
      // invoice goes to where the dialog was opened from, never into a
      // second registration of the same invoice.
      router.replace(`/supplier-invoices/${invoiceId}`)
      return
    }
    closeNewInvoice()
    fetchInvoices()
  }

  // The search and the year first, then the tab: what the search finds that
  // the tab leaves out is counted below the list.
  // The OCR too (lib/supplier-invoices/list-search.ts): a bank row or a
  // payment advice may carry nothing else.
  const matchingInvoices = invoices.filter((inv) => supplierInvoiceMatchesSearch(inv, searchTerm) !== null)
  const { rows: searchedInvoices } = rowsInYear(matchingInvoices, fyPeriod)
  const { rows: filteredInvoices, outsideYear } = rowsInYear(matchingInvoices.filter(TAB_FILTER[activeTab]), fyPeriod)
  // Said on the segments, whose counts cover every year. The Status picker's
  // views carry no count, and a paid invoice of another year is not missed.
  const otherYearsCount = SEGMENT_TABS.includes(activeTab) ? outsideYear : 0
  // Invoices the search finds that the tab leaves out. A search on the
  // default view for a paid invoice must not read as "not registered", or the
  // invoice is registered twice: one line under the list says how many and
  // opens them under Alla, with the search kept. Counted once the whole
  // register has landed, so the number is the whole register's.
  const isSearching = searchTerm.trim() !== ''
  const hiddenHitCount = isSearching && wholeRegisterLoaded ? searchedInvoices.length - filteredInvoices.length : 0


  // Tri-state cycle: asc → desc → back to the API default (due date asc).
  const updateSort = (column: SupplierInvoiceListSortColumn) => {
    resetPaging()
    setSort((current) => {
      if (current?.column !== column) return { column, direction: 'asc' }
      return current.direction === 'asc' ? { column, direction: 'desc' } : null
    })
  }

  const sortedInvoices = sort ? sortSupplierInvoiceList(filteredInvoices, sort) : filteredInvoices

  // Grouping: bucket the sorted rows through the shared helper and flatten
  // back so paging, range selection and the detail pager walk the exact
  // rendered order. Order is never touched here: for a payment queue the
  // API's forfallodatum-ascending default is the order that matters (what
  // falls due first goes first), and an active column sort governs the rest.
  const { orderedInvoices, rowGroupKeys, groupMeta } = useMemo(() => {
    const keys = new Map<string, string | null>()
    if (groupMode === 'none') {
      for (const inv of sortedInvoices) keys.set(inv.id, null)
      return {
        orderedInvoices: sortedInvoices,
        rowGroupKeys: keys,
        groupMeta: new Map<string, { label: string; count: number }>(),
      }
    }
    const grouped =
      groupMode === 'status'
        ? groupRows(sortedInvoices, {
            keyOf: (inv) => {
              const key = isAwaitingPayment(inv.status) ? 'awaiting' : 'settled'
              return { key, label: key }
            },
            order: STATUS_SECTION_ORDER,
          })
        : groupMode === 'supplier'
          ? groupRows(sortedInvoices, {
              keyOf: (inv) => {
                const label = inv.supplier?.name ?? UNKNOWN_GROUP_KEY
                // Bucket by id, not display name: two suppliers can share one.
                return { key: inv.supplier_id ?? label, label }
              },
              order: (a, b) => a.label.localeCompare(b.label, 'sv'),
            })
          : groupRows(sortedInvoices, {
              keyOf: (inv) => {
                const key = (inv.invoice_date ?? '').slice(0, 7) || UNKNOWN_GROUP_KEY
                return { key, label: key }
              },
              order: (a, b) => b.key.localeCompare(a.key),
            })
    const flat: typeof sortedInvoices = []
    for (const entry of grouped.rows) {
      keys.set(entry.row.id, entry.groupKey)
      flat.push(entry.row)
    }
    return { orderedInvoices: flat, rowGroupKeys: keys, groupMeta: grouped.meta }
  }, [groupMode, sortedInvoices])
  // The rows on screen: the ordered list cut at visibleCount.
  const visibleInvoices = orderedInvoices.slice(0, visibleCount)
  // What the rows on screen cannot say themselves: which account paid, whether
  // the accounts were searched (lib/supplier-invoices/payment-facts.ts). The
  // list shows each row's state at once and adds the proof when it lands.
  const today = todayIsoStockholm()
  const paymentFacts = useSupplierInvoicePaymentFacts(
    visibleInvoices
      .filter((inv) => supplierInvoicePaymentStateNeedsProof(inv, today))
      .map((inv) => ({ id: inv.id, version: inv.updated_at })),
  )
  // Status sections only earn headers when there is more than one of them;
  // supplier/month grouping is an explicit ask, so headers always show.
  const showGroupHeaders = groupMode !== 'none' && (groupMode !== 'status' || groupMeta.size > 1)

  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(intlDateLocale(locale), { month: 'long', year: 'numeric' }),
    [locale],
  )
  function groupHeaderLabel(key: string): string {
    const meta = groupMeta.get(key)
    const count = meta?.count ?? 0
    if (groupMode === 'status') {
      return key === 'awaiting' ? t('section_awaiting', { count }) : t('section_settled', { count })
    }
    if (groupMode === 'month' && key !== UNKNOWN_GROUP_KEY) {
      const label = monthFormatter.format(new Date(`${key}-01T00:00:00`))
      return `${label.charAt(0).toLocaleUpperCase('sv-SE')}${label.slice(1)} (${count})`
    }
    if (key === UNKNOWN_GROUP_KEY) return `${t('group_unknown')} (${count})`
    return `${meta?.label ?? key} (${count})`
  }

  // The grouping reaches the address (?group=) through useListViewAddress above.
  const updateGroup = (mode: GroupMode) => {
    setGroupMode(mode)
    resetPaging()
  }

  // Detail-pager context: the list as rendered (filtered + sectioned +
  // sorted), written when the user navigates into a row. The list's own
  // address rides along for the invoice's link back here.
  const rememberListContext = () => {
    // A search still resting reaches the address before the row's navigation.
    flushListAddress()
    writeListContext(listContextKey('supplier-invoices', company?.id), {
      ids: orderedInvoices.map((inv) => inv.id),
      href: listHref,
    })
  }

  // The list as it stands, for the way back (supplierInvoiceListLastRead):
  // only the whole register with no read on its way. Taken when the list
  // unmounts, and kept only when the address it left for is one of its
  // invoices: a row opened in a new tab, or a navigation that never happens,
  // keeps nothing.
  const listAsItStands = useRef<() => { key: string; read: SupplierInvoiceListLastRead } | null>(() => null)
  useEffect(() => {
    listAsItStands.current = () => {
      if (!company || !wholeReadOnScreen.current || isLoading || loadFailed || historyPending) return null
      return { key: lastReadKey(company.id), read: { invoices, payeeMarkers } }
    }
  })
  useEffect(
    () => () => {
      const kept = isRecordPath(window.location.pathname, SUPPLIER_INVOICE_RECORD_BASE) ? listAsItStands.current() : null
      if (kept) supplierInvoiceListLastRead.set(kept.key, kept.read)
    },
    [],
  )

  // Each segment's count, over every year (the rows follow the sidebar's year;
  // otherYearsLine says how many it leaves out).
  const segmentCount = (tab: ListTab) => invoices.filter(TAB_FILTER[tab]).length
  // The invoices that wait on their attest: the Registrerade segment carries their mark.
  const attestWaiting = attestWaitCount(invoices)

  // An invoice with an open bank payment, or with a payment provider, takes no new payment: no checkbox
  // (the server refuses it in both channels anyway).
  const isRowSelectable = (inv: ListInvoice) => isBatchSelectable(inv, abroadPaymentsAvailable) && !takesNoNewPayment(openPaymentMarker(inv))
  const selectableInvoices = filteredInvoices.filter(isRowSelectable)
  // The selection is the payable invoices of the current tab, filter and
  // search: a row they hide leaves it (useBulkSelection). Ranges walk the
  // rows on screen in rendered order (sorted, then sectioned by the active
  // grouping): the list is cut at visibleCount, so rows below it are not in
  // a range, as on the invoice list.
  const selection = useBulkSelection(
    selectableInvoices.map((inv) => inv.id),
    { rangeIds: visibleInvoices.filter(isRowSelectable).map((inv) => inv.id) },
  )
  const { selectedIds, toggle: toggleSelect } = selection
  // What the picked invoices come to, per currency: the sum to have in the
  // bank before paying them.
  const selectedAmountLabel = selectionTotals(selectableInvoices.filter((inv) => selectedIds.has(inv.id)))
    .map((total) => formatCurrency(total.amount, total.currency))
    .join(', ')

  // Labels the excluded rows in the payment dialog ("Derome CD3014794407"),
  // so a server-side exclusion never reads as a bare UUID. An invoice without
  // a supplier number is labelled by its supplier alone.
  const invoiceLabelById = new Map(
    invoices.map((inv) => [
      inv.id,
      `${inv.supplier?.name ?? ''} ${inv.supplier_invoice_number ?? ''}`.trim(),
    ]),
  )

  const handleBatchCreated = () => {
    selection.clear()
    fetchInvoices()
  }

  useEffect(() => {
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (cancelled) return
        setBankPaymentsAvailable(data.available)
        setPaymentProviders(data.payment_providers ?? [])
        // A provider pays abroad whether or not the bank payments do.
        setAbroadPaymentsAvailable((data.available && data.cross_border === true) || (data.payment_providers ?? []).length > 0)
        const inTheWay = data.readiness === 'verification_needed' || data.readiness === 'verification_pending'
        setVerificationInTheWay(inTheWay && data.verification ? data.verification : null)
      })
      .catch(() => {
        if (!cancelled) setBankPaymentsAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Drafts made, approved or sent to the bank: the list and the chips move.
  const handleBankPaymentDone = () => {
    selection.clear()
    fetchInvoices()
  }

  async function handleApprove(id: string) {
    clearRowFailure()
    setApprovingId(id)
    try {
      const res = await fetch(`/api/supplier-invoices/${id}/approve`, { method: 'POST' })
      const result = await res.json()
      if (!res.ok) {
        failRow(id, `${t('approve_failed_title')}: ${getErrorMessage(result, { context: 'supplier_invoice', locale })}`)
        // Re-sync from the server: an operator about to pay must see the
        // invoice's true approval state, not an optimistic guess.
        fetchInvoices()
      } else {
        toast({ title: t('approved_title'), description: t('approved_description') })
        // Trust the server's status: an attested invoice that is still past due
        // stays labelled 'overdue' rather than flipping to 'approved'. An
        // incomplete payload is not an excuse to invent either field: the row an
        // operator is about to pay must show real state, so re-read instead.
        const approved = result?.data as Partial<SupplierInvoice> | undefined
        if (!approved?.status || !approved.approved_at) {
          fetchInvoices()
          return
        }
        setInvoices((prev) =>
          prev.map((inv) =>
            inv.id === id
              ? { ...inv, status: approved.status!, approved_at: approved.approved_at!, waits_for_attest: false }
              : inv,
          ),
        )
      }
    } catch {
      failRow(id, `${t('approve_failed_title')}: ${getErrorMessage(null, { context: 'supplier_invoice', locale })}`)
      fetchInvoices()
    } finally {
      setApprovingId(null)
    }
  }

  // "Inlagd i banken" (#2220): the payment was typed into the bank by hand.
  // A mark, not a payment: the server writes one timestamp and the DB clears
  // it when the payment lands, so the row patch here is the whole story.
  async function handleBankEntered(id: string, entered: boolean) {
    clearRowFailure()
    setBankEnteringId(id)
    try {
      const res = await fetch(`/api/supplier-invoices/${id}/bank-entered`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entered }),
      })
      const result = await res.json()
      if (!res.ok) {
        failRow(id, `${t('bank_entered_failed_title')}: ${getErrorMessage(result, { context: 'supplier_invoice', locale })}`)
        // The refusal usually means the row moved (paid meanwhile): re-read
        // rather than leave a bock the server does not agree with.
        fetchInvoices()
        return
      }
      const updated = result?.data as { bank_entered_at?: string | null } | undefined
      setInvoices((prev) =>
        prev.map((inv) =>
          inv.id === id ? { ...inv, bank_entered_at: updated?.bank_entered_at ?? null } : inv,
        ),
      )
    } catch {
      failRow(id, `${t('bank_entered_failed_title')}: ${getErrorMessage(null, { context: 'supplier_invoice', locale })}`)
      fetchInvoices()
    } finally {
      setBankEnteringId(null)
    }
  }

  // The views that show the whole register when nothing is filtered.
  const showsWholeRegister = activeTab === 'all' || activeTab === 'outstanding'

  // A row's attest in words (lib/supplier-invoices/list-attest.ts decides
  // which): "Väntar på Kim", "Under gränsen", "Kim 3 nov.".
  function attestText(attest: ListAttest): string {
    switch (attest.kind) {
      case 'waiting': {
        const [first, ...rest] = attest.on
        if (!first) return t('attest_waiting')
        return rest.length === 0
          ? t('attest_waiting_on', { name: first })
          : t('attest_waiting_on_more', { name: first, more: rest.length })
      }
      case 'rejected':
        return attest.by ? t('attest_rejected_by', { name: attest.by }) : t('attest_rejected')
      case 'blocked':
        return t('attest_blocked')
      case 'below_threshold':
        return t('attest_below_threshold')
      case 'supplier_never':
        return t('attest_supplier_never')
      case 'attested': {
        const date = shortDate(attest.at, locale).replace('.', '')
        return attest.by ? t('state_attested_by', { name: attest.by, date }) : t('state_attested_at', { date })
      }
    }
  }

  // "3 träffar bland betalda, krediterade och makulerade. Visa alla": under
  // the rows, or in their place when the tab has none. On Att hantera what
  // it leaves out is the settled invoices; another tab leaves out open ones
  // too.
  const hiddenHitsLine = hiddenHitCount > 0 && (
    <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
      <span>
        {activeTab === 'outstanding'
          ? t('search_hidden_hits_settled', { count: hiddenHitCount })
          : t('search_hidden_hits', { count: hiddenHitCount })}
      </span>
      <Button variant="link" onClick={() => changeTab('all')}>
        {t('show_all')}
      </Button>
    </div>
  )
  // The invoices the segment counts and the chosen year leaves out, one click
  // away: under the rows, or in their place when the year has none.
  const otherYearsLine = otherYearsCount > 0 && (
    <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
      <span>{t('hidden_other_years', { count: otherYearsCount })}</span>
      <Button variant="link" onClick={() => followPeriodId(null)}>
        {tFiscalYear('empty_show_all')}
      </Button>
    </div>
  )

  return (
    <div className="space-y-8">
      {/* Page header (concept scene 21): title + help + primary action.
          The help popover carries the payment model (convention 7): approval
          attests for payment; payments reconcile via bank matching, so there
          is deliberately no mark-as-paid button here. */}
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="page-header-lead">
          <span className="flex items-center gap-2">
            <h1 className="page-header-title">{t('title')}</h1>
            <HelpPopover>{attests ? t('help_body') : t('help_body_no_attest')}</HelpPopover>
          </span>
          {/* The facts line (design convention 2): in the bar from md up,
              the first line under it on a phone (PageHeaderBelow). */}
          {reskontraLine && (
            <p data-below="" className="page-header-meta text-muted-foreground">
              {reskontraLine}
            </p>
          )}
        </div>
        {/* The two ways an invoice gets here: mailed in by the supplier,
            or registered by hand. */}
        <PageHeaderActions className="flex min-w-0 items-center gap-2">
          <SupplierInboxAddress />
          {canWrite ? (
            <Button size="toolbar" onClick={openNewInvoice}>
              <PlusIcon className="h-4 w-4" />
              {t('register_invoice')}
            </Button>
          ) : (
            <Button size="toolbar" disabled title={t('viewer_disabled_tooltip')}>
              <LockClosedIcon className="h-4 w-4" />
              {t('register_invoice')}
            </Button>
          )}
        </PageHeaderActions>
      </div>
      {/* Kept from the first paint, so the list does not move when it lands. */}
      {(reskontraLine || reskontraExpected) && (
        <PageHeaderBelow>
          <p className="min-h-5">
            {reskontraLine}
            <span aria-hidden="true" />
          </p>
        </PageHeaderBelow>
      )}

      {/* The list holds supplier invoices only. Someone who looks here for a
          card purchase or an expense is told where those start. */}
      <p className="max-w-2xl text-[13px] text-muted-foreground">{t('where_receipts')}</p>

      <SelfBillingDraftsSection onIssued={() => void fetchInvoices()} />

      {/* Toolbar (V7 list toolbars): the view segments first, the remaining
          status views in the Status picker, then sök and Mer at the right
          end; the year is the sidebar's. A view has one door. */}
      <div className="flex flex-wrap items-center gap-2">
        {/* The segments scroll sideways on a phone instead of pushing the page wide. */}
        <div className="max-w-full overflow-x-auto rounded-lg">
          <SegmentedControl<ListTab>
            aria-label={t('status_picker_aria')}
            className="whitespace-nowrap"
            value={activeTab}
            onChange={(next) => changeTab(next)}
            options={segmentTabs.map((tab) => ({
              value: tab,
              // Registrerade carries the attest mark its waiting rows carry.
              label: listTabCarriesAttestMark(tab, attests, attestWaiting) ? (
                <>
                  <AttestMark />
                  {t(TAB_LABEL_KEYS[tab])}
                </>
              ) : (
                t(TAB_LABEL_KEYS[tab])
              ),
              // Not known until the list is read: a 0 then would be a claim.
              count: isLoading || (loadFailed && invoices.length === 0) ? undefined : segmentCount(tab),
            }))}
          />
        </div>
        <ContextPicker
          value={activeTab}
          onChange={(id) => changeTab(id as ListTab)}
          ariaLabel={t('status_picker_aria')}
          triggerLabel={
            SEGMENT_TABS.includes(activeTab)
              ? t('status_picker_label')
              : t(TAB_LABEL_KEYS[activeTab])
          }
          items={pickerTabs.map((tab) => ({
            id: tab,
            label: t(TAB_LABEL_KEYS[tab]),
          }))}
        />
        {/* The way into paying several at once, in view before anything is
            ticked: the row boxes show only on hover, and the bulk bar (which
            also offers it) only once a row is ticked. */}
        {canWrite && selectedIds.size === 0 && selectableInvoices.length > 1 && (
          <Button variant="outline" size="toolbar" onClick={selection.selectAll}>
            {t('bulk_select_all', { count: selectableInvoices.length })}
          </Button>
        )}
        <ToolbarSearch
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
          placeholder={t('search_placeholder')}
          value={searchTerm}
          onChange={(e) => changeSearch(e.target.value)}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="toolbar" aria-label={t('group_picker_aria')}>
              {tCommon('more')}
              <ChevronDownIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            {/* Betalfiler has no gate of its own: the page is linked from
                Betalningar for every company, and Skapa betalfil in the bulk
                bar below is unconditional too. */}
            <DropdownMenuItem onSelect={() => router.push('/supplier-invoices/payment-files')}>
              <DocumentTextIcon className="h-4 w-4" />
              {t('payment_files_link')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('group_by')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={groupMode} onValueChange={(v) => updateGroup(v as GroupMode)}>
              {GROUP_MODES.map((mode) => (
                <DropdownMenuRadioItem key={mode} value={mode}>
                  {t(GROUP_LABEL_KEYS[mode])}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Bulkbar: appears once anything is selected (transactions-page shape). */}
      <BulkSelectionBar
        selection={selection}
        selectableCount={selectableInvoices.length}
        countLabel={t('bulkbar_selected', { count: selectedIds.size })}
        amountLabel={selectedAmountLabel}
        selectAllLabel={t('bulk_select_all', { count: selectableInvoices.length })}
        clearLabel={t('bulk_clear')}
      >
        {bankPaymentsAvailable && verificationInTheWay && <PaymentsVerificationLine verification={verificationInTheWay} compact onChange={setVerificationInTheWay} />}
        {bankPaymentsAvailable && (
          <Button onClick={() => setShowPayViaBankDialog(true)}>
            {t('bulk_pay_via_bank')}
          </Button>
        )}
        <Button variant={bankPaymentsAvailable ? 'outline' : 'default'} onClick={() => setShowPaymentDialog(true)}>
          {t('bulk_create_file')}
        </Button>
        {paymentProviders.map((provider) => (
          <Button
            key={provider.connection_id}
            variant="outline"
            onClick={() => {
              setHandoffIds(Array.from(selectedIds))
              setHandoffProvider(provider)
            }}
          >
            {tHandoff('send_to', { provider: provider.name })}
          </Button>
        ))}
      </BulkSelectionBar>

      {loadFailed && invoices.length > 0 && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchInvoices() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {isLoading || (historyPending && activeTab === 'paid') ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-16', right: true },
            { bar: 'w-20', cell: 'hidden sm:table-cell', right: true },
            { bar: 'w-20', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadFailed && invoices.length === 0 ? (
        <LoadError title={t('load_failed_title')} onRetry={() => void fetchInvoices()} />
      ) : filteredInvoices.length === 0 && isSearching ? (
        // Until the whole register has landed, "no match" may not be true:
        // the loading line below says it is coming, or the line above says
        // the read failed. A search of spaces only finds every row, so it
        // takes the empty states below.
        hiddenHitsLine || otherYearsLine ? (
          <>
            {otherYearsLine}
            {hiddenHitsLine}
          </>
        ) : (
          wholeRegisterLoaded && (
            <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
              <span data-ph-mask="">{t('no_search_results_description', { term: searchTerm })}</span>
              <Button variant="link" onClick={() => setSearchTerm('')}>
                {tCommon('clear_search')}
              </Button>
            </div>
          )
        )
      ) : filteredInvoices.length === 0 && otherYearsCount > 0 ? (
        // All of it dated in another räkenskapsår than the sidebar's: the view
        // never says nothing is left when something is, and the way to those
        // invoices is one click.
        <DataListEmpty
          icon={<DocumentArrowUpIcon className="h-5 w-5" />}
          title={t('hidden_other_years', { count: otherYearsCount })}
          action={
            <Button variant="outline" size="toolbar" onClick={() => followPeriodId(null)}>
              {tFiscalYear('empty_show_all')}
            </Button>
          }
        />
      ) : filteredInvoices.length === 0 && activeTab === 'outstanding' && invoices.length > 0 ? (
        <EmptyState
          tone="done"
          icon={CheckIcon}
          title={t('empty_outstanding_title')}
          secondaryActionLabel={t('show_all')}
          onSecondaryAction={() => changeTab('all')}
        />
      ) : filteredInvoices.length === 0 && searchedInvoices.length === 0 && wholeRegisterLoaded && emptyYear ? (
        // Nothing dated in the chosen räkenskapsår, invoices in others: name
        // the year and offer the current one instead of the first invoice.
        <FiscalYearEmpty
          offer={emptyYear}
          icon={<DocumentArrowUpIcon className="h-5 w-5" />}
          title={(year) => t('empty_year_title', { year })}
          description={t('empty_year_description')}
          onScopeChange={resetPaging}
        />
      ) : filteredInvoices.length === 0 ? (
        // No search here: an empty register under Alla or the default view
        // offers the first invoice, another view says it has none.
        <DataListEmpty
          icon={<DocumentArrowUpIcon className="h-5 w-5" />}
          title={t('empty_title')}
          description={showsWholeRegister ? t('empty_description_all') : t('empty_description_category')}
          action={
            showsWholeRegister && canWrite ? (
              <Button onClick={openNewInvoice}>{t('register_invoice')}</Button>
            ) : undefined
          }
        />
      ) : (
        /* Column budget (#2262): the content column is the viewport minus the
           sidebar, the frame gutter and the page padding, about 1000px on a
           1280-wide laptop. Every nowrap column adds its
           widest header or cell to the table's minimum width; past the budget
           the wrapper scrolls sideways, Leverantör collapses to its header
           width and Status is cut at the edge. That is why the list carries
           one date (förfaller: the payer's date and the default order) and a
           short Kvar header. Fakturadatum, OCR and Moms are extra columns a
           person switches on (EXTRA_COLUMN_CLASS), drawn only from the width
           where they have room; below it they live in the detail view. The
           trailing column is one slot for the row's next step: Godkänn while
           attest is pending, the I banken bock (#2220) once attested; it is
           sized for the bock plus its label, the wider of the two. On a phone
           (below sm) the row is Leverantör, Förfaller, Belopp and that slot,
           sized to what it holds: Fakturanr and Status are in the detail view
           the row opens. */
        <div className="@container -mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                {canWrite && <th className={cn(TH_CLASS, 'w-[26px] !pl-1')} aria-hidden="true"></th>}
                <SortableTh
                  label={t('th_supplier')}
                  className="w-full"
                  direction={sort?.column === 'supplier' ? sort.direction : null}
                  onSort={() => updateSort('supplier')}
                />
                <SortableTh
                  label={t('th_invoice_number')}
                  className="hidden sm:table-cell"
                  direction={sort?.column === 'number' ? sort.direction : null}
                  onSort={() => updateSort('number')}
                />
                {/* OCR does not sort: it is a reference to look up, not an order. */}
                {extraColumns.has('ocr') && (
                  <th className={cn(TH_CLASS, EXTRA_COLUMN_CLASS)}>{t('th_ocr')}</th>
                )}
                {extraColumns.has('invoice_date') && (
                  <SortableTh
                    label={t('th_invoice_date')}
                    className={cn('text-right', EXTRA_COLUMN_CLASS)}
                    align="right"
                    direction={sort?.column === 'invoice_date' ? sort.direction : null}
                    onSort={() => updateSort('invoice_date')}
                  />
                )}
                <SortableTh
                  label={t('th_due_date')}
                  className="text-right"
                  align="right"
                  direction={sort?.column === 'due' ? sort.direction : null}
                  onSort={() => updateSort('due')}
                />
                <SortableTh
                  label={t('th_amount')}
                  className="text-right"
                  align="right"
                  direction={sort?.column === 'amount' ? sort.direction : null}
                  onSort={() => updateSort('amount')}
                />
                {extraColumns.has('vat') && (
                  <SortableTh
                    label={t('th_vat')}
                    className={cn('text-right', EXTRA_COLUMN_CLASS)}
                    align="right"
                    direction={sort?.column === 'vat' ? sort.direction : null}
                    onSort={() => updateSort('vat')}
                  />
                )}
                <SortableTh
                  label={t('th_remaining')}
                  className="hidden text-right lg:table-cell"
                  align="right"
                  direction={sort?.column === 'remaining' ? sort.direction : null}
                  onSort={() => updateSort('remaining')}
                />
                <SortableTh
                  label={t('th_status')}
                  className="hidden sm:table-cell"
                  direction={sort?.column === 'status' ? sort.direction : null}
                  onSort={() => updateSort('status')}
                />
                <th className={cn(TH_CLASS, 'text-right sm:w-[108px]')}>
                  {/* The extra columns, chosen per person. It sits on the
                      table it changes, as on Transaktioner, and only where
                      the columns have room. */}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className={cn(
                          '-my-2 align-middle text-muted-foreground hover:text-foreground',
                          EXTRA_COLUMN_CHOOSER_CLASS,
                        )}
                        aria-label={t('columns_button')}
                        title={t('columns_button')}
                      >
                        <AdjustmentsHorizontalIcon className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-[12rem]">
                      <DropdownMenuLabel>{t('columns_label')}</DropdownMenuLabel>
                      {SUPPLIER_INVOICE_OPTIONAL_COLUMNS.map((c) => (
                        <DropdownMenuItem
                          key={c.id}
                          onSelect={(e) => e.preventDefault()}
                          onClick={() => toggleExtraColumn(c.id)}
                        >
                          <CheckIcon className={cn('h-4 w-4', extraColumns.has(c.id) ? 'opacity-100' : 'opacity-0')} />
                          {t(c.labelKey)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </th>
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {visibleInvoices.map((inv, rowIndex) => {
                // Paid or not, in the words every surface uses
                // (lib/supplier-invoices/payment-state.ts).
                const paymentState = supplierInvoicePaymentState(inv, { today, proof: paymentFacts[inv.id]?.proof })
                // Aged-but-unapproved invoices sit on 'overdue' (the cron flips
                // them there), so attest keys off approved_at, not the status.
                // Without an attest step (attests above) nothing waits for it.
                const canApprove =
                  attests && canApproveSupplierInvoice(inv) && !inv.is_credit_note && canWrite
                const selectable = canWrite && isRowSelectable(inv)
                // What already covers the invoice: a bank payment (one that
                // still waits for its signature says so), a standing
                // "I banken" tick, or a file (openPaymentMarker).
                const openPayment = openPaymentMarker(inv)
                // "Inlagd i banken" (#2220) shares the trailing slot with
                // Godkänn, so it appears once attest is done. Viewers see the
                // bock only when it is set (state, not a control). Paying by
                // hand is no option while a bank payment is open.
                const bankEntered = !!inv.bank_entered_at
                const showBankEntered =
                  !canApprove &&
                  !inv.auto_debit &&
                  canMarkSupplierInvoiceBankEntered(inv, companySettings?.accounting_method, attestPolicyOn) &&
                  (bankEntered || (canWrite && !takesNoNewPayment(openPayment)))
                // Found by its OCR alone: the list has no column for it, so
                // the row shows it (under the number, under the supplier on
                // a phone) or nothing on the row would say why it is here.
                const referenceHit =
                  inv.payment_reference && supplierInvoiceMatchesSearch(inv, searchTerm) === 'reference'
                    ? t('search_hit_reference', { reference: inv.payment_reference })
                    : null
                // Same shape as the customer list: the section header is a
                // sibling row decided from the previous row's key.
                const groupKey = rowGroupKeys.get(inv.id) ?? null
                const prevKey =
                  rowIndex > 0 ? rowGroupKeys.get(visibleInvoices[rowIndex - 1].id) ?? null : undefined
                const showHeader = showGroupHeaders && groupKey !== null && groupKey !== prevKey
                const numberLink = (
                  <IntentLink
                    href={`/supplier-invoices/${inv.id}`}
                    className="hover:underline"
                    onClick={(e) => {
                      e.stopPropagation()
                      rememberListContext()
                    }}
                  >
                    {inv.supplier_invoice_number ?? (
                      <span className="text-muted-foreground">{t('number_missing')}</span>
                    )}
                  </IntentLink>
                )
                // Who attested or whom it waits for, after the state: the
                // list has no column to spare (lib/supplier-invoices/list-attest.ts).
                // Only while the invoice waits to be attested or paid: past
                // that the line says what pays it, or what did.
                const attestLine =
                  attests && (paymentState?.code === 'to_attest' || paymentState?.code === 'to_pay')
                    ? listAttestLine(inv.attest, inv.status)
                    : null
                return (
                  <Fragment key={inv.id}>
                    {showHeader && (
                      <tr data-no-stagger>
                        <td
                          colSpan={(canWrite ? 9 : 8) + extraColumns.size}
                          className={cn(
                            'border-b-hairline px-1 pb-1.5 text-xs font-medium text-muted-foreground',
                            rowIndex === 0 ? 'pt-4' : 'pt-6',
                          )}
                        >
                          {groupHeaderLabel(groupKey)}
                        </td>
                      </tr>
                    )}
                  <tr
                    className={cn(
                      'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                      selectedIds.has(inv.id) && 'bg-secondary/40',
                    )}
                    onClick={() => {
                      rememberListContext()
                      router.push(`/supplier-invoices/${inv.id}`)
                    }}
                    // The whole row opens the invoice, so the press warms its
                    // route as the number link does on hover.
                    onMouseDown={() => router.prefetch(`/supplier-invoices/${inv.id}`)}
                    onTouchStart={() => router.prefetch(`/supplier-invoices/${inv.id}`)}
                  >
                    {/* Hover-revealed selection checkbox (JournalEntryList shape). */}
                    {canWrite && (
                      <td
                        className={cn(TD_CLASS, 'w-[26px] !pl-1 py-[9px] select-none')}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {selectable && (
                          <RowSelectCheckbox
                            checked={selectedIds.has(inv.id)}
                            revealed={selectedIds.size > 0}
                            onClick={(e) => {
                              shiftHeld.current = e.shiftKey
                            }}
                            onCheckedChange={() => toggleSelect(inv.id, shiftHeld.current)}
                            aria-label={t('bulk_select_row')}
                          />
                        )}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'max-w-0 w-full')}>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate" title={inv.supplier?.name || undefined}>{inv.supplier?.name || '-'}</span>
                        {payeeMarkers.has(inv.id) && (
                          <Badge variant="warning" className="shrink-0 font-normal">
                            {t('payee_alert_badge')}
                          </Badge>
                        )}
                      </span>
                      {referenceHit && (
                        <span className="block break-all text-xs text-muted-foreground tabular-nums sm:hidden">
                          {referenceHit}
                        </span>
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap tabular-nums sm:table-cell')}>
                      {/* A moment's hover on the number shows the invoice's
                          first page, so the row can be checked against it. */}
                      {inv.document_id ? (
                        <UnderlagHoverPreview
                          documentId={inv.document_id}
                          label={invoiceLabelById.get(inv.id) || t('number_missing')}
                        >
                          <span>{numberLink}</span>
                        </UnderlagHoverPreview>
                      ) : (
                        numberLink
                      )}
                      {/* A självfaktura: the number is the company's own (crm#1367). */}
                      {inv.is_self_billed && (
                        <Badge variant="outline" className="ml-2 font-normal">
                          {t('badge_self_billed')}
                        </Badge>
                      )}
                      {referenceHit && (
                        <span
                          className={cn(
                            'block text-xs text-muted-foreground',
                            // The OCR column shows it where it has room.
                            extraColumns.has('ocr') && WHERE_EXTRA_COLUMNS_SHOW_HIDDEN_CLASS,
                          )}
                        >
                          {referenceHit}
                        </span>
                      )}
                    </td>
                    {extraColumns.has('ocr') && (
                      <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums text-muted-foreground', EXTRA_COLUMN_CLASS)}>
                        {inv.payment_reference || '-'}
                      </td>
                    )}
                    {extraColumns.has('invoice_date') && (
                      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right date-figures text-muted-foreground', EXTRA_COLUMN_CLASS)}>
                        {formatDate(inv.invoice_date)}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right date-figures text-muted-foreground')}>
                      {formatDate(inv.due_date)}
                    </td>
                    {/* Belopp rounds like the detail page when the invoice's
                        öresavrundning flag is on; "kvar att betala" stays
                        öre-exact (it is the actual outstanding debt). */}
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums rr-mask')}>
                      {formatRowAmount(supplierInvoiceDisplayFigures({
                        total: inv.total,
                        currency: inv.currency,
                        ore_rounding: inv.ore_rounding,
                      }).toPay, inv.currency)}
                    </td>
                    {/* The stored moms in the invoice's currency, as the
                        detail page shows it. */}
                    {extraColumns.has('vat') && (
                      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums rr-mask', EXTRA_COLUMN_CLASS)}>
                        {formatRowAmount(inv.vat_amount, inv.currency)}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums rr-mask lg:table-cell')}>
                      {formatRowAmount(inv.remaining_amount, inv.currency)}
                    </td>
                    {/* One chip for the state, a marker chip beside it only
                        where it adds a fact (lib/supplier-invoices/payment-state-display.ts).
                        A standing "I banken" tick is the bock in the trailing cell: no second chip. */}
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap date-figures sm:table-cell')}>
                      <PaymentStateChips
                        invoice={inv}
                        state={paymentState}
                        attests={attests}
                        hideMarkers={showBankEntered ? ['bank_entered'] : undefined}
                        note={
                          attestLine && (
                            <span
                              className="ml-1 inline-flex min-w-0 max-w-48 items-center gap-1.5 text-xs text-muted-foreground"
                              title={
                                attestLine.attest.kind === 'waiting' && attestLine.attest.on.length > 1
                                  ? attestLine.attest.on.join(', ')
                                  : undefined
                              }
                            >
                              {attestLine.waits && <AttestMark />}
                              <span data-ph-mask="" className="min-w-0 truncate">
                                {attestText(attestLine.attest)}
                              </span>
                            </span>
                          )
                        }
                      />
                    </td>
                    {/* Attest as a hover action on registered rows (concept):
                        approval gates payment, so it lives right on the row. */}
                    <td
                      className={cn(TD_CLASS, 'whitespace-nowrap text-right')}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {/* A row button, not a bare link: on a touch screen it
                          is 40px high, so a near miss is not swallowed by
                          the cell that stops the row's click. -my-1 keeps
                          the row 44px with a mouse. */}
                      {canApprove && (
                        <span className={HOVER_REVEAL_CLASS}>
                          <Button
                            type="button"
                            variant="row"
                            className={cn('-my-1', approvingId !== null && 'pointer-events-none opacity-50')}
                            onClick={() => handleApprove(inv.id)}
                          >
                            {t('approve')}
                          </Button>
                        </span>
                      )}
                      {/* The bock (#2220): hover-revealed until set, then it
                          stays, because a set bock is the state the payer
                          scans for. */}
                      {showBankEntered && (
                        <label
                          className={cn(
                            'inline-flex select-none items-center gap-2 text-xs text-muted-foreground',
                            canWrite ? 'cursor-pointer' : 'cursor-default',
                            bankEntered ? 'opacity-100' : HOVER_REVEAL_CLASS,
                            bankEnteringId === inv.id && 'pointer-events-none opacity-50',
                          )}
                        >
                          <Checkbox
                            checked={bankEntered}
                            disabled={!canWrite}
                            onCheckedChange={(value) => handleBankEntered(inv.id, value === true)}
                            aria-label={t('bank_entered_aria')}
                            className="border-foreground duration-150"
                          />
                          {t('bank_entered_label')}
                        </label>
                      )}
                    </td>
                  </tr>
                  {failureFor(inv.id) && (
                    <tr>
                      <td colSpan={(canWrite ? 9 : 8) + extraColumns.size} className="px-2 pb-2">
                        <RowFailure>{failureFor(inv.id)}</RowFailure>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* A search may find a paid invoice too: until the history lands the
          list says it is still coming, rather than letting "no match" stand. */}
      {!isLoading &&
        historyPending &&
        activeTab !== 'paid' &&
        (activeTab === 'all' || isSearching) && (
          <p className="py-3 text-[13px] text-muted-foreground">{t('history_loading')}</p>
        )}

      {!isLoading && (
        <ShowMoreFooter
          shown={visibleCount}
          total={orderedInvoices.length}
          onMore={() => setVisibleCount((count) => count + SHOW_MORE_STEP)}
        />
      )}

      {!isLoading && filteredInvoices.length > 0 && otherYearsLine}
      {!isLoading && filteredInvoices.length > 0 && hiddenHitsLine}

      {showNewInvoice && (
        <NewSupplierInvoiceDialog
          open
          onOpenChange={(open) => {
            if (!open) closeNewInvoice()
          }}
          inboxItemId={inboxItemId}
          initialSupplierId={initialSupplierId}
          onCreated={handleCreated}
        />
      )}

      {showPaymentDialog && (
        <PaymentFileDialog
          open
          onOpenChange={(open) => {
            if (!open) setShowPaymentDialog(false)
          }}
          invoiceIds={Array.from(selectedIds)}
          invoiceLabelById={invoiceLabelById}
          onCreated={handleBatchCreated}
        />
      )}

      {handoffProvider && (
        <ProviderHandoffDialog
          open
          onOpenChange={(open) => {
            if (!open) setHandoffProvider(null)
          }}
          provider={handoffProvider}
          invoiceIds={handoffIds}
          invoiceLabelById={invoiceLabelById}
          onSent={handleBatchCreated}
        />
      )}

      {showPayViaBankDialog && (
        <PayViaBankDialog
          open
          onOpenChange={(open) => {
            if (!open) setShowPayViaBankDialog(false)
          }}
          invoiceIds={Array.from(selectedIds)}
          invoiceLabelById={invoiceLabelById}
          onDone={handleBankPaymentDone}
        />
      )}
    </div>
  )
}
