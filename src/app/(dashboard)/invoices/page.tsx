'use client'

import { excludeCreditNotes, isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { useState, useEffect, useMemo, useRef } from 'react'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { groupRows, listLines, ungrouped } from '@/lib/lists/group-rows'
import { sumOre } from '@/lib/money'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { createClient } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { ReskontraTieSentence, useReskontraTie } from '@/components/reports/ReskontraTie'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { Badge } from '@/components/ui/badge'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { RowStatus, type RowStatusDescriptor } from '@/components/ui/row-status'
import { AttnLine } from '@/components/ui/attn-line'
import { IntentLink } from '@/components/ui/intent-link'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { DataListEmpty } from '@/components/ui/data-list'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import {
  TH_CLASS,
  TD_CLASS,
  QUIET_LINK_CLASS,
  RowSelectCheckbox,
  SortableTh,
  SHOW_MORE_STEP,
  ShowMoreFooter,
} from '@/components/ui/dry-table'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { ContextPicker } from '@/components/common/ContextPicker'
import { SplitButton, type SplitButtonOption } from '@/components/ui/split-button'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState, resolveInitialMode } from '@/lib/ui-state/client'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { legacyListEditorHref, newEditorHref } from '@/lib/invoices/editor/new-editor-params'
import { formatCurrency, formatDate, formatRowAmount, listMixesCurrencies, intlDateLocale } from '@/lib/utils'
import { cn } from '@/lib/utils'
import { invoiceDisplayNumber } from '@/lib/invoices/display'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { invoiceBookingMoment } from '@/lib/bookkeeping/booking-mode'
import { invoiceAwaitsBooking } from '@/lib/invoices/awaits-booking'
import { matchesInvoiceSearch } from '@/lib/invoices/invoice-search'
import {
  INVOICE_LIST_TABS,
  QUOTE_LIST_TABS,
  isQuoteRow,
  isUnbookedInList,
  matchesInvoiceListTab,
  matchesQuoteListTab,
  parseInvoiceListTab,
  parseQuoteListTab,
  segmentViewActive,
  statusPickerTabs,
  invoiceListSegmentTabs,
  QUOTE_LIST_SEGMENT_TABS,
  type AnyListTab,
  type InvoiceListTab,
  type QuoteListTab,
} from '@/lib/invoices/invoice-list-tabs'
import { isInvoiceTypeEnabled, visibleInvoiceListTabs } from '@/lib/invoices/invoice-type-toggles'
import type { CollectionsStage } from '@accounted/connect-contract'
import { CHIP_LABEL_KEYS, CHIP_VARIANTS, collectionChipKind } from '@/lib/collections/stages'
import {
  capitalizeFirst,
  collectionsEntryShown,
  providerWords,
  useCollectionsAvailability,
} from '@/components/collections/collections-client'
import { RemindersOfferRow, useInvoiceListReminders } from '@/components/reminders/InvoiceListReminders'
const TurnOnRemindersSheet = dynamic(() => import('@/components/reminders/TurnOnRemindersSheet').then((m) => m.TurnOnRemindersSheet))
import { bulkSendable } from '@/lib/collections/bulk-handover'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { useInvoiceListVariant } from '@/lib/invoices/list-variant'
import {
  fetchInvoiceRegisterCoverage,
  NO_INVOICE_REGISTER_COVERAGE,
  type InvoiceRegisterCoverage,
} from '@/lib/reports/invoice-register-coverage'
import {
  INVOICE_LIST_SORT_COLUMNS,
  sortInvoiceList,
  type InvoiceListSort,
  type InvoiceListSortColumn,
} from '@/lib/invoices/invoice-list-sort'
import { invoiceRowTone, type InvoiceRowTone } from '@/lib/invoices/invoice-list-row-tone'
import {
  withDeductionFacts,
  type InvoiceDeductionFacts,
  type InvoiceListRow,
} from '@/lib/invoices/invoice-list-row'
import {
  ROT_RUT_LIST_FILTERS,
  matchesRotRutListFilter,
  parseRotRutListFilter,
  rotRutListStateOf,
  type RotRutListFilter,
  type RotRutListState,
} from '@/lib/invoices/rot-rut-list-status'
import { listContextKey, writeListContext } from '@/lib/navigation/list-context'
import { listSortKeys, readListSearch, readListSort } from '@/lib/navigation/list-view-query'
import { isRecordPath, lastReadKey } from '@/lib/lists/last-read'
import {
  INVOICE_RECORD_BASE,
  invoiceListLastRead,
  type InvoiceListCollectionCase,
  type InvoiceListLastRead,
  type InvoiceListRegisterFacts,
} from '@/lib/invoices/invoice-list-last-read'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import {
  AdjustmentsHorizontalIcon,
  ArrowPathRoundedSquareIcon,
  BellAlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DocumentArrowDownIcon,
  DocumentArrowUpIcon,
  DocumentIcon,
  DocumentTextIcon,
  PercentBadgeIcon,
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
import { StartCard } from '@/components/dashboard/StartCard'
import { FiscalYearEmpty, useEmptyYearOffer } from '@/components/common/FiscalYearEmpty'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { useIsInvoicer } from '@/lib/hooks/use-is-invoicer'
import type { BulkSendInvoice } from '@/components/invoices/BulkSendInvoicesDialog'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { invoiceRowStatus } from '@/lib/invoices/status-display'
import { todayIsoStockholm, isPastDue } from '@/lib/dates/iso'

// "Skicka till inkasso (N)" opens on a click: loaded then, not with the list.
const BulkHandoverDialog = dynamic(() => import('@/components/collections/BulkHandoverDialog').then((m) => m.BulkHandoverDialog))
// "Bokför och skicka (N)" opens on a click: loaded then, not with the list.
const BulkSendInvoicesDialog = dynamic(() => import('@/components/invoices/BulkSendInvoicesDialog').then((m) => m.BulkSendInvoicesDialog))


const CREATE_MODES = ['faktura', 'aterkommande', 'sjalvfaktura'] as const

// The status views and their one predicate live in lib/invoices/invoice-list-tabs:
// the visible rows, the per-view counts in the ContextPicker and the status
// sections all go through it, so the annotation always matches what the view
// will show. The quotes variant (/quotes) swaps in the quote views; the
// status sections stay invoice-only (that grouping is hidden for quotes).
type ListTab = AnyListTab
const matchesListTab = matchesInvoiceListTab

// Row grouping: sections in the table body. 'none' (the flat list) is the
// default; the other modes are opt-in via ?group= and mirror the
// supplier-invoices layout (payment queue as its own section).
const GROUP_MODES = ['status', 'customer', 'month', 'none'] as const
type GroupMode = (typeof GROUP_MODES)[number]
const STATUS_SECTION_ORDER = ['drafts', 'unsent', 'awaiting', 'settled'] as const
/** Sentinel bucket for rows with no customer or no date. Not a display
 *  string: the header renders t('group_unknown') for it. */
const UNKNOWN_GROUP_KEY = 'unknown'
const GROUP_LABEL_KEYS: Record<GroupMode, string> = {
  status: 'group_status',
  customer: 'group_customer',
  month: 'group_month',
  none: 'group_none',
}

// The list's own width (its @container) from which Fakturadatum has room
// beside the other columns: below it neither the column nor its chooser
// shows, so a narrow list stays as it is. The list's width, not the window's,
// so the docked assistant and a hidden area menu count. Measured in Firefox:
// at 1280px wide with the area menu shown the list is 882px, and the other
// columns take at most about 770px of it (seven-digit amounts, the
// skattereduktion column and an overdue självfaktura's status with its badge).
const INVOICE_DATE_COLUMN_CLASS = 'hidden @min-[860px]:table-cell'
const INVOICE_DATE_CHOOSER_CLASS = 'hidden @min-[860px]:inline-flex'

type StatusGroup = (typeof STATUS_SECTION_ORDER)[number]
/** Sections reuse the tab predicates so the two can never drift: what the
 *  Utkast, Ej skickade and Obetalda tabs show is what the sections bucket. */
function statusGroupOf(invoice: ListInvoice): StatusGroup {
  if (matchesListTab(invoice, 'draft')) return 'drafts'
  if (matchesListTab(invoice, 'unsent')) return 'unsent'
  if (matchesListTab(invoice, 'unpaid')) return 'awaiting'
  return 'settled'
}

// Row tone (#2215): the list must read without the status column. Settled
// rows recede to muted text, open rows keep the foreground, and the overdue
// chip stays the one marker on its row (one status indicator per element;
// semantic colours stay data-only, convention 12). This Record is the swap
// surface if the operator prefers colour: a row tint is
// 'bg-success/[0.04]' / 'bg-warning/[0.05]' / 'bg-destructive/[0.05]'; a
// left-edge bar is '[&>td:first-child]:border-l-2 [&>td:first-child]:border-l-success'
// and its warning/destructive siblings. Nothing else in the row changes.
const ROW_TONE_CLASS: Record<InvoiceRowTone, string> = {
  settled: 'text-muted-foreground',
  open: '',
  overdue: '',
  none: '',
}

const TAB_LABEL_KEYS: Record<ListTab, string> = {
  all: 'tab_all',
  unpaid: 'tab_unpaid',
  overdue: 'tab_overdue',
  unsent: 'tab_unsent',
  draft: 'tab_draft',
  paid: 'tab_paid',
  proforma: 'tab_proforma',
  delivery_note: 'tab_delivery_note',
  credit: 'tab_credit',
  cancelled: 'tab_cancelled',
  collections: 'tab_collections',
  written_off: 'tab_written_off',
  unbooked: 'tab_unbooked',
  // Quote views (/quotes): the decision states share the row chip labels.
  open: 'quote_status_open',
  accepted: 'quote_status_accepted',
  declined: 'quote_status_declined',
  expired: 'quote_status_expired',
}

/** A list row: the columns the list reads, plus the begäran and
 *  deduction-kind facts the skattereduktion column reads
 *  (lib/invoices/invoice-list-row.ts). */
type ListInvoice = InvoiceListRow

const ROT_RUT_STATE_LABEL_KEYS: Record<NonNullable<RotRutListState>, string> = {
  claimable: 'rot_rut_status_claimable',
  generated: 'rot_rut_status_generated',
  submitted: 'rot_rut_status_submitted',
  paid: 'rot_rut_status_paid',
  partially_paid: 'rot_rut_status_partially_paid',
  rejected: 'rot_rut_status_rejected',
  cancelled: 'rot_rut_status_cancelled',
}
const rotRutFilterLabelKey = (filter: RotRutListFilter): string =>
  filter === 'all' ? 'rot_rut_filter_all' : ROT_RUT_STATE_LABEL_KEYS[filter]

/** Chips mark exceptions (convention 5): a begäran on its way or approved is
 *  the normal state of a ROT/RUT invoice and reads as muted text; only a
 *  partial approval and an avslag deviate. */
const ROT_RUT_EXCEPTION_VARIANT: Partial<
  Record<NonNullable<RotRutListState>, RowStatusDescriptor['variant']>
> = {
  partially_paid: 'warning',
  rejected: 'destructive',
}

/** An open collection case on an invoice, as the list shows it (collection_open_invoice_ids). */
type ListCollectionCase = InvoiceListCollectionCase

/** Ids behind the "Peppol misslyckades" chip (GET /api/invoices/peppol-failed). */
async function fetchPeppolFailedInvoiceIds(): Promise<string[]> {
  const response = await fetch('/api/invoices/peppol-failed')
  if (!response.ok) throw new Error(`peppol-failed answered ${response.status}`)
  const body = (await response.json()) as { data?: unknown }
  return Array.isArray(body.data) ? body.data.filter((id): id is string => typeof id === 'string') : []
}

export default function InvoicesPage() {
  // 'invoices' (default) or 'quotes': /quotes renders this same component
  // inside InvoiceListVariantProvider. A quote is not an invoice, so the two
  // never share rows: each variant scopes the fetched list to its own kind.
  const variant = useInvoiceListVariant()
  const isQuotesList = variant === 'quotes'
  const listPath = isQuotesList ? '/quotes' : '/invoices'
  const listTabs: readonly ListTab[] = isQuotesList ? QUOTE_LIST_TABS : INVOICE_LIST_TABS
  // The Swedish calendar day Förfallna and the overdue count read (lib/invoices/overdue.ts).
  const today = todayIsoStockholm()
  const { company, isSandbox } = useCompany()
  // Fiscal-year scope (convention 8): null = all years.
  // The year is app-wide context (the sidebar); "all years" lists everything.
  const { period: fyPeriod, ready: fyReady } = useFiscalScope()
  // The rows are read for this scope: the chosen fiscal year, or every year.
  const scopeKey = fyPeriod ? `${fyPeriod.period_start}..${fyPeriod.period_end}` : 'all'
  // The list as it stood when it was left for one of its invoices, for the
  // same company, kind and year, while nothing has changed since
  // (lib/invoices/invoice-list-last-read.ts): its rows, chips and company
  // facts are the state the list opens with, and the first read reconciles
  // behind them instead of from a skeleton. Used once: the mount clears it.
  const [lastRead] = useState(() =>
    company && fyReady ? invoiceListLastRead.get(lastReadKey(company.id, variant, scopeKey)) : null,
  )
  useEffect(() => {
    invoiceListLastRead.clear()
  }, [])
  // Open collection cases per invoice: the chips and the "Hos inkasso" view.
  const [collectionCases, setCollectionCases] = useState<ReadonlyMap<string, ListCollectionCase>>(
    () => lastRead?.collectionCases ?? new Map(),
  )
  const inCollectionIds = useMemo(
    () => new Set([...collectionCases].filter(([, c]) => c.inCollection).map(([id]) => id)),
    [collectionCases],
  )
  // Collection cases a person must look at (collection_attention_case_ids):
  // the Att göra row lands on "Hos inkasso", so they are listed there too.
  // `failed` holds the refused handovers, which have no open case to chip.
  const [collectionAttention, setCollectionAttention] = useState<{ all: ReadonlySet<string>; failed: ReadonlySet<string> }>(
    () => lastRead?.collectionAttention ?? { all: new Set(), failed: new Set() },
  )
  // Collections in play for the company (offered, or something open): the
  // list then shows Förfallna and Hos inkasso as visible views and an
  // administrator can send from Förfallna. Nothing changes while collections
  // is hidden.
  const collectionsAvailability = useCollectionsAvailability()
  const collectionsShown = !isQuotesList && collectionsEntryShown(collectionsAvailability)
  const collectionsToday = collectionsShown ? todayIsoStockholm() : undefined
  const matchesTab = (invoice: ListInvoice, tab: ListTab): boolean =>
    isQuotesList
      ? matchesQuoteListTab(invoice, tab as QuoteListTab)
      : matchesInvoiceListTab(invoice, tab as InvoiceListTab, {
          inCollection: inCollectionIds,
          collectionAttention: collectionAttention.all,
          today,
          booksLater,
        })
  // Bokför och skicka emails the customers: never from a sandbox, and only with the plan's email sending.
  const canEmail = useEmailSending() && !isSandbox
  // The invoicing-only role reaches the invoice list, not the reminder
  // overview or the Peppol failures (lib/auth/invoicer-role.ts): those reads
  // are left out for it instead of being refused on every visit (for #206).
  const isInvoicer = useIsInvoicer()
  const { canWrite } = useCanWrite()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [invoices, setInvoices] = useState<ListInvoice[]>(() => lastRead?.invoices ?? [])
  // Issued invoices whose latest Peppol delivery failed: the
  // "Peppol misslyckades" chip. Same definition as the Att göra row.
  const [peppolFailedIds, setPeppolFailedIds] = useState<ReadonlySet<string>>(() => lastRead?.peppolFailedIds ?? new Set())
  // Settings-driven gates from the session-cached settings row
  // (lib/reference-data), derived instead of copied into state.
  const { settings: companySettings } = useCompanySettings()
  const oreRounding: boolean = companySettings?.ore_rounding ?? true
  // Invoice kinds hidden in Inställningar > Försäljning drop out of the
  // Ny faktura menu and the status views; existing rows stay under Alla.
  // Quotes are not among them: they have their own page and nav row.
  const proformaEnabled = isInvoiceTypeEnabled(companySettings, 'proforma_enabled')
  const recurringEnabled = isInvoiceTypeEnabled(companySettings, 'recurring_invoices_enabled')
  const selfBillingEnabled = isInvoiceTypeEnabled(companySettings, 'self_billing_enabled')
  const rotRutEnabled: boolean = companySettings?.rot_rut_enabled ?? false
  // Booking mode drives which rows are bulk-bookable (kontantmetoden: none).
  const accountingMethod: string = companySettings?.accounting_method ?? 'accrual'
  const deferInvoiceBooking: boolean = companySettings?.defer_invoice_booking ?? false
  // Sent invoices wait for a separate Bokför step: the list then marks the
  // ones still without a verifikat and has a view of them. False until the
  // settings are read, so nothing is called unbooked on a guess.
  const booksLater = invoiceBookingMoment(companySettings) === 'manual'
  // Radix' onCheckedChange carries no mouse event: the preceding click records
  // whether shift was held, for range selection.
  const shiftHeld = useRef(false)
  const [showBulkBookConfirm, setShowBulkBookConfirm] = useState(false)
  const [isBulkBooking, setIsBulkBooking] = useState(false)
  // The invoices "Bokför och skicka" / "Skicka" was opened for, fixed while its
  // dialog is open: the selection and the list change under it as they go out.
  const [bulkSendInvoices, setBulkSendInvoices] = useState<BulkSendInvoice[] | null>(null)
  const [isLoading, setIsLoading] = useState(lastRead === null)
  // The last read failed. With no rows on screen the list says so in place
  // of them; rows already on screen stay, with one line above them.
  const [loadFailed, setLoadFailed] = useState(false)
  // The newest thousand rows are on screen and the older ones are still
  // arriving ('loading': a register above one page, first load only), or
  // their read failed ('failed'): the list then says that it is partial and
  // offers the read again, because counts, search and Förfallna cover only
  // what is loaded.
  const [olderRows, setOlderRows] = useState<'loading' | 'failed' | null>(null)
  // Bumped by every load and on unmount: a load that is no longer the
  // newest drops its late pages instead of writing them over a newer list.
  const loadSeq = useRef(0)
  // What the list asks the company as a whole, now that it loads only the
  // chosen fiscal year (fetchInvoices): any row at all (the start card),
  // any invoice past due (Dröjsmålsränta), and the deduction invoices of
  // every year (the ROT/RUT action and its dialog). Null until read, and
  // never read when all years are loaded: the rows answer it then.
  const [registerFacts, setRegisterFacts] = useState<InvoiceListRegisterFacts | null>(() => lastRead?.registerFacts ?? null)
  // The scope the rows on screen were read for: another year is another read.
  const loadedScope = useRef<string | null>(lastRead ? scopeKey : null)
  // The scope of the complete read on screen, set when its rows land and
  // null while a read is on its way: what the list keeps its rows under when
  // a row is opened (invoiceListLastRead), and only then.
  const rowsReadFor = useRef<string | null>(lastRead ? scopeKey : null)
  // The view (search, sort, status, grouping, ROT/RUT) opens from the address
  // (lib/navigation/list-view-query.ts), so Back from an invoice, its link
  // back here and a reload show the list as it was. Read once, on mount; from
  // then on the state is the view and the address follows it (listHref below).
  const [searchTerm, setSearchTerm] = useState(() => readListSearch(searchParams))
  const [sort, setSort] = useState<InvoiceListSort | null>(() => readListSort(searchParams, INVOICE_LIST_SORT_COLUMNS))
  const [activeTab, setActiveTab] = useState<ListTab>(() => {
    // Deep links from the worklist and older bookmarks: ?status= / ?tab=.
    const param = searchParams.get('status') ?? searchParams.get('tab')
    return (isQuotesList ? parseQuoteListTab(param) : parseInvoiceListTab(param)) ?? 'all'
  })
  // Grouping sits behind a gear at the right (same as Inköp).
  const [groupMode, setGroupMode] = useState<GroupMode>(() => {
    const param = searchParams.get('group')
    return param && GROUP_MODES.includes(param as never) ? (param as GroupMode) : 'none'
  })
  // Grouped per customer, each customer is one row that folds out: the
  // customers opened here. Every customer starts folded.
  const [openCustomers, setOpenCustomers] = useState<ReadonlySet<string>>(() => new Set())
  // ROT/RUT begäran filter (#2426), ?rotrut=. 'all' is the URL-less default.
  const [rotRutFilter, setRotRutFilter] = useState<RotRutListFilter>(
    () => parseRotRutListFilter(searchParams.get('rotrut')) ?? 'all',
  )
  // The address follows the view with the History API, the way the verifikat
  // list does it: no navigation and no server render per search, view or
  // sort. Each default owns the address without its key; ?tab= is the older
  // spelling of ?status=, read on arrival and written as status.
  const { href: listHref, flush: flushListAddress } = useListViewAddress(listPath, {
    status: activeTab === 'all' ? null : activeTab,
    tab: null,
    group: groupMode === 'none' ? null : groupMode,
    rotrut: rotRutFilter === 'all' ? null : rotRutFilter,
    q: searchTerm,
    ...listSortKeys(sort),
  })
  const [visibleCount, setVisibleCount] = useState(SHOW_MORE_STEP)
  const emptyYear = useEmptyYearOffer(fyPeriod?.id ?? null)
  const { toast } = useToast()
  const supabase = createClient()
  const t = useTranslations('invoices')
  const tCommon = useTranslations('common')
  const tCollections = useTranslations('collections')
  const tReminders = useTranslations('reminders_setup')
  const locale = useLocale()
  const tStart = useTranslations('start_cards')
  const { uiState, loaded: uiStateLoaded } = useUiState()
  // Fakturadatum is an extra column, off until the person switches it on.
  // The choice is stored on them (ui_state.ci_columns), so it follows them to
  // every company. /quotes lists quotes, not invoices, so it does not offer it.
  const [shownColumns, setShownColumns] = useState<string[] | null>(null)
  const showInvoiceDate =
    !isQuotesList && (shownColumns ?? uiState?.ci_columns?.shown ?? []).includes('invoice_date')
  const toggleInvoiceDate = () => {
    const next = showInvoiceDate ? [] : ['invoice_date']
    // The column takes its sort with it: the list never stays ordered by a
    // column nobody can see.
    if (showInvoiceDate && sort?.column === 'invoice_date') setSort(null)
    setShownColumns(next)
    persistUiState({ ci_columns: { shown: next } })
  }
  // Reminders (accounted#104): the offer or the status control, read once
  // after the list has loaded and only while REMINDERS_SENDING_ENABLED is on.
  const reminders = useInvoiceListReminders(!isQuotesList && !isLoading && !isInvoicer)
  // The kundreskontra against 1510, in the top bar: read once the list is on
  // screen, nothing until it has arrived (lib/reports/reskontra-tie.ts). The
  // invoicing-only role reaches no reports, and a quote is no receivable.
  const { tie: reskontraTie, expected: reskontraExpected } = useReskontraTie('customer', {
    enabled: !isQuotesList && !isInvoicer && !isLoading,
    accountingMethod: companySettings ? (companySettings.accounting_method ?? null) : undefined,
  })

  // "Ny faktura" (and offert, proforma, självfaktura, copy) is its own page,
  // the one-screen editor at /invoices/new. Old links that opened the list's
  // dialog (?new=1, ?quote=1, ?copy=<id>: bookmarks, agent intents) are
  // rewritten to it. The ROT/RUT file dialog (?rot-rut=1) opens on its own page.
  const legacyHref = searchParams.has('rot-rut')
    ? '/invoices/rot-rut?new=1'
    : legacyListEditorHref(searchParams)
  useEffect(() => {
    if (legacyHref) router.replace(legacyHref)
  }, [legacyHref, router])
  const openNewInvoice = () => router.push(newEditorHref())
  const openNewSelfBilled = () => router.push(newEditorHref({ type: 'self_billed' }))
  const openNewQuote = () => router.push(newEditorHref({ type: 'quote' }))
  const openNewProforma = () => router.push(newEditorHref({ type: 'proforma' }))

  // Begäran om utbetalning (Lag 2009:194 8 §) only concerns companies selling
  // ROT/RUT-eligible work to consumers, so the action stays out of the header
  // for everyone else. It appears once the company has invoiced a deduction
  // (the payout can never precede that invoice), or once ROT/RUT is opted into
  // in tax settings. Not scoped to the fiscal-year filter: a payout is claimed
  // the year after payment, so last year's invoices are exactly the relevant
  // ones.
  const showRotRutAction =
    !isQuotesList &&
    (rotRutEnabled ||
      invoices.some((invoice) => (invoice.deduction_total ?? 0) > 0) ||
      (registerFacts?.deductionLines.length ?? 0) > 0)
  // The begäran column and its filter share that gate: a company without
  // ROT/RUT never sees an empty column or a picker with nothing to pick.
  const showRotRut = showRotRutAction
  // Dröjsmålsränta (accounted#38) has its own page; the way there appears
  // once an issued invoice is past its due date, the only case it can list.
  const showLateInterestAction =
    !isQuotesList &&
    (registerFacts?.anyPastDue ||
    invoices.some(
      (invoice) =>
        invoice.document_type === 'invoice' &&
        !isCreditNoteDocument(invoice) &&
        invoice.status !== 'draft' &&
        invoice.status !== 'cancelled' &&
        isPastDue(invoice.due_date, today),
    ))
  // Invoice-register coverage (see lib/reports/invoice-register-coverage.ts):
  // a migrated or backfilled company has invoices that live only as verifikat,
  // so this list looks complete for periods it doesn't cover. One quiet attn
  // line discloses the boundary; without it the user's next step is "those
  // invoices were never sent" (the 2026-09-01 report: nearly double-invoiced).
  // Null until the read has answered. A failed read answers with covers_from
  // null, and the line then says that the books could not be checked.
  const [registerCoverage, setRegisterCoverage] = useState<InvoiceRegisterCoverage | null>(null)
  useEffect(() => {
    setRegisterCoverage(null)
    if (!company) return
    let cancelled = false
    ;(async () => {
      const coverage = await fetchInvoiceRegisterCoverage(supabase, company.id).catch(
        () => NO_INVOICE_REGISTER_COVERAGE,
      )
      if (!cancelled) setRegisterCoverage(coverage)
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company?.id])

  /**
   * The begäran each invoice sits in and the kinds of its deduction lines, by
   * invoice id: what the skattereduktion column reads beyond the row. Two
   * small reads for the company instead of two embeds on every invoice.
   */
  async function fetchDeductionFacts(companyId: string): Promise<Map<string, InvoiceDeductionFacts>> {
    const [requests, deductionInvoices] = await Promise.all([
      // Every begäran of the company with the invoices in it, whatever the
      // invoice's deduction is today (a reverted deduction keeps its
      // begäran history in the column).
      fetchAllRows<{ id: string; status: string; created_at: string; items: Array<{ invoice_id: string }> | null }>(
        ({ from, to }) =>
          supabase
            .from('rot_rut_payout_requests')
            .select('id, status, created_at, items:rot_rut_payout_request_items(invoice_id)')
            .eq('company_id', companyId)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        { dedupeBy: (row) => row.id },
      ),
      // The deduction lines (kind only) of the invoices that carry a
      // deduction: they tell a grön teknik invoice, requested in
      // Skatteverkets e-tjänst, from one still to put in a file.
      fetchAllRows<{ id: string; deduction_lines: Array<{ deduction_type: string | null }> | null }>(
        ({ from, to }) =>
          supabase
            .from('invoices')
            .select('id, deduction_lines:invoice_items(deduction_type)')
            .eq('company_id', companyId)
            .gt('deduction_total', 0)
            .not('deduction_lines.deduction_type', 'is', null)
            // Ordered the way the partial index on (company_id,
            // deduction_total) is, with id to make it total. Ordered by id
            // alone, Postgres walks the primary key across every company
            // looking for a first page of matches: 3.5 s for a company with
            // no deduction invoice, against 9 ms this way (production,
            // 2026-11-12).
            .order('deduction_total', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        { dedupeBy: (row) => row.id },
      ),
    ])
    const facts = new Map<string, InvoiceDeductionFacts>()
    for (const { items, ...request } of requests) {
      for (const item of items ?? []) {
        const entry = facts.get(item.invoice_id) ?? {}
        entry.rot_rut_items = [...(entry.rot_rut_items ?? []), { request }]
        facts.set(item.invoice_id, entry)
      }
    }
    for (const invoice of deductionInvoices) {
      facts.set(invoice.id, { ...facts.get(invoice.id), deduction_lines: invoice.deduction_lines })
    }
    return facts
  }

  async function fetchInvoices() {
    if (!company) return
    const seq = ++loadSeq.current
    const isCurrent = () => seq === loadSeq.current
    // Skeleton takeover only while nothing is on screen: refetches after an
    // action (bulk Bokför) reconcile BEHIND the rendered table. Collapsing
    // hundreds of rows to 3 skeleton stubs and replaying the stagger-enter
    // entrance for a row-scoped action was the "booking feels glitchy" jump.
    // Another fiscal year starts from the skeleton: the rows on screen are
    // last year's, and the list filters them out the moment the year changes.
    const scope = fyPeriod ? { from: fyPeriod.period_start, to: fyPeriod.period_end } : null
    const scopeChanged = loadedScope.current !== scopeKey
    loadedScope.current = scopeKey
    rowsReadFor.current = null
    if (scopeChanged && invoices.length > 0) setInvoices([])
    const firstLoad = invoices.length === 0 || scopeChanged
    if (firstLoad) setIsLoading(true)

    // The list paints after ONE page. It used to wait for the whole
    // register, a page of 1000 at a time, each page carrying two embeds per
    // invoice that Postgres evaluated for every invoice of the company
    // before sorting: 2.8 s a page and 32 pages for the largest register in
    // production (31 600 invoices), about 90 s of skeleton. Now the first
    // page shows the newest thousand rows, the older ones arrive behind
    // them, and a row carries the list's columns only.
    let resolveFirstPage: (rows: ListInvoice[] | null) => void = () => {}
    const firstPagePromise = new Promise<ListInvoice[] | null>((resolve) => {
      resolveFirstPage = resolve
    })
    const allRowsPromise = fetchAllRows<ListInvoice>(
      ({ from, to }) => {
        const query = supabase
          .from('invoices')
          .select(
            'id, customer_id, invoice_number, external_invoice_number, is_self_billed, document_type, status, quote_status, invoice_date, due_date, valid_until, subtotal, total, total_sek, currency, ore_rounding, credited_ore_rounding, credited_invoice_id, credit_undone_at, remaining_amount, paid_at, deduction_total, journal_entry_id, invoice_marking, credit_open_at_import, customer:customers(name)',
          )
          .eq('company_id', company.id)
        // /quotes asks the database for quotes only instead of paging
        // through every invoice to keep a handful (document_type is NOT
        // NULL, default 'invoice'). The invoice list still loads every
        // kind: its start card shows only for a company with no rows at
        // all, and a filter here would show it to a quotes-only company.
        // The cast names the row PostgREST answers with: the client is not
        // generated from the schema, so it types the to-one customer embed
        // as an array.
        const kind = isQuotesList ? query.eq('document_type', 'quote') : query
        // Only the chosen fiscal year: the list shows that year and nothing
        // else, and a company with years of invoices read all of them first
        // (31 600 for the largest register) to filter them in the browser.
        const scoped = scope ? kind.gte('invoice_date', scope.from).lte('invoice_date', scope.to) : kind
        return scoped
          .order('invoice_date', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to) as unknown as PromiseLike<{ data: ListInvoice[] | null; error: { message: string } | null }>
      },
      {
        dedupeBy: (invoice) => invoice.id,
        // A refetch behind a rendered table replaces it in one step: showing
        // its first page would shrink the list to a thousand rows and back.
        onFirstPage: firstLoad ? (rows) => resolveFirstPage(rows) : undefined,
      },
    )
    // A register that fits in one page (or a failed read) has no first page
    // to hand over: the wait below ends when the read itself does.
    allRowsPromise.then(
      () => resolveFirstPage(null),
      () => resolveFirstPage(null),
    )
    // Part of the rows, not a chip: without them every paid ROT/RUT invoice
    // would read "att begära", so a failed read here is a failed list read.
    // The quotes list has no skattereduktion column. Settled, so a read that
    // fails while the chips are still on their way is not left unhandled.
    const firstPaint = Promise.allSettled([
      firstPagePromise,
      isQuotesList ? new Map<string, InvoiceDeductionFacts>() : fetchDeductionFacts(company.id),
    ])

    // The chips beside the rows: a failed one leaves its chips as they were
    // (they mark an exception, and the Att göra row carries the same count).
    const chipReads = Promise.allSettled([
      // The same definition as the Att göra row (peppol_failed_invoice_ids).
      // Quotes are never sent via Peppol.
      isQuotesList || isInvoicer ? Promise.resolve<string[]>([]) : fetchPeppolFailedInvoiceIds(),
      // Open collection cases (an obligation read: shown whatever the start
      // gates say). Quotes never have one.
      isQuotesList
        ? Promise.resolve(null)
        : Promise.resolve(supabase.rpc('collection_open_invoice_ids', { p_company_id: company.id })),
      isQuotesList
        ? Promise.resolve(null)
        : Promise.resolve(supabase.rpc('collection_attention_case_ids', { p_company_id: company.id })),
      // The company as a whole, for what one year cannot answer. Read only
      // when the list holds one year.
      scope
        ? Promise.resolve(
            (isQuotesList
              ? supabase.from('invoices').select('id').eq('company_id', company.id).eq('document_type', 'quote')
              : supabase.from('invoices').select('id').eq('company_id', company.id)
            ).limit(1),
          )
        : Promise.resolve(null),
      // isPastDue on an issued invoice that is not a credit note
      // (excludeCreditNotes: the rule isCreditNoteDocument reads).
      scope && !isQuotesList
        ? Promise.resolve(
            excludeCreditNotes(
              supabase
                .from('invoices')
                .select('id')
                .eq('company_id', company.id)
                .eq('document_type', 'invoice')
                .not('status', 'in', '(draft,cancelled)')
                .lt('due_date', today),
            ).limit(1),
          )
        : Promise.resolve(null),
    ])
    const [
      [peppolFailedResult, collectionsResult, collectionAttentionResult, anyRowResult, pastDueResult],
      [firstPageResult, factsResult],
    ] = await Promise.all([chipReads, firstPaint])
    if (!isCurrent()) return
    if (!scope) {
      setRegisterFacts(null)
    } else {
      const deductionLines =
        factsResult.status === 'fulfilled'
          ? [...factsResult.value.values()]
              .filter((facts) => facts.deduction_lines !== undefined)
              .map((facts) => ({ deduction_lines: facts.deduction_lines ?? null }) as Pick<ListInvoice, 'deduction_lines'>)
          : []
      const readOk = (r: PromiseSettledResult<unknown>) =>
        r.status === 'fulfilled' && r.value && !(r.value as { error?: unknown }).error
      const rowsOf = (r: PromiseSettledResult<unknown>) =>
        r.status === 'fulfilled' ? ((r.value as { data?: unknown[] | null } | null)?.data ?? []) : []
      setRegisterFacts({
        // A failed read answers as if there were rows: the start card is for
        // a company with nothing, never a guess.
        anyRow: readOk(anyRowResult) ? rowsOf(anyRowResult).length > 0 : true,
        anyPastDue: readOk(pastDueResult) ? rowsOf(pastDueResult).length > 0 : false,
        deductionLines,
      })
    }
    if (peppolFailedResult.status === 'fulfilled') setPeppolFailedIds(new Set(peppolFailedResult.value))
    if (collectionsResult.status === 'fulfilled' && collectionsResult.value && !collectionsResult.value.error) {
      const rows = (collectionsResult.value.data ?? []) as Array<{
        invoice_id: string
        stage: CollectionsStage
        in_collection: boolean
        display_name: string | null
      }>
      setCollectionCases(
        new Map(rows.map((r) => [r.invoice_id, { stage: r.stage, inCollection: r.in_collection, displayName: r.display_name }])),
      )
    }
    if (collectionAttentionResult.status === 'fulfilled' && collectionAttentionResult.value && !collectionAttentionResult.value.error) {
      const rows = (collectionAttentionResult.value.data ?? []) as Array<{ invoice_id: string; reason: string }>
      setCollectionAttention({
        all: new Set(rows.map((r) => r.invoice_id)),
        failed: new Set(rows.filter((r) => r.reason === 'submission_failed').map((r) => r.invoice_id)),
      })
    }

    // Whether the newest page is on screen: a later failure is then the
    // older rows' own line, not a failed list.
    let partialShown = false
    try {
      if (factsResult.status === 'rejected') throw factsResult.reason
      const facts = factsResult.value
      const firstPage = firstPageResult.status === 'fulfilled' ? firstPageResult.value : null
      if (firstPage) {
        setInvoices(withDeductionFacts(firstPage, facts))
        setIsLoading(false)
        setLoadFailed(false)
        setOlderRows('loading')
        partialShown = true
      }
      const allRows = await allRowsPromise
      if (!isCurrent()) return
      rowsReadFor.current = scopeKey
      setInvoices(withDeductionFacts(allRows, facts))
      setLoadFailed(false)
      setOlderRows(null)
    } catch {
      if (!isCurrent()) return
      // The list says it in place (LoadError, or one line above the rows
      // already on screen) instead of a toast.
      if (!partialShown) setLoadFailed(true)
      // Rows on screen that are only the newest page stay marked as partial.
      setOlderRows((state) => (state === 'loading' ? 'failed' : state))
    }
    setIsLoading(false)
  }

  useEffect(() => {
    // Read once the fiscal-year scope is known (the provider is ready once
    // the company's years are loaded, a failed read meaning every year), and
    // again for another year: the list holds only the year it shows.
    if (!fyReady) return
    fetchInvoices()
    return () => {
      // An unmounted list, or one moved to another year, takes no more pages.
      loadSeq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fyReady, scopeKey])

  const normalizedSearch = searchTerm.trim().toLocaleLowerCase('sv-SE')
  // Search + fiscal-year scope, before the status view: the per-view counts
  // in the ContextPicker are computed on this same base so they always equal
  // the rows the view would show.
  const searchScopedInvoices = useMemo(
    () =>
      invoices.filter((invoice) => {
        // Each list shows its own kind only: quotes on /quotes, the rest here.
        if (isQuoteRow(invoice) !== isQuotesList) return false
        const matchesSearch = matchesInvoiceSearch(invoice, normalizedSearch)

        const matchesFy =
          !fyPeriod ||
          (invoice.invoice_date >= fyPeriod.period_start &&
            invoice.invoice_date <= fyPeriod.period_end)

        return matchesSearch && matchesFy
      }),
    [fyPeriod, invoices, isQuotesList, normalizedSearch],
  )
  // The ROT/RUT filter sits between search/FY and the status view, so the
  // status counts honour it while its own counts are taken one level up.
  const scopedInvoices = useMemo(
    () =>
      rotRutFilter === 'all'
        ? searchScopedInvoices
        : searchScopedInvoices.filter((invoice) => matchesRotRutListFilter(invoice, rotRutFilter)),
    [rotRutFilter, searchScopedInvoices],
  )
  const filteredInvoices = useMemo(
    () => scopedInvoices.filter((invoice) => matchesTab(invoice, activeTab)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matchesTab only varies with isQuotesList, the collection ids, today and booksLater
    [activeTab, isQuotesList, scopedInvoices, inCollectionIds, collectionAttention, today, booksLater],
  )
  const sortedInvoices = useMemo(
    () => (sort ? sortInvoiceList(filteredInvoices, sort, oreRounding) : filteredInvoices),
    [filteredInvoices, oreRounding, sort],
  )
  // Grouping: bucket the sorted rows through the shared helper, then flatten
  // back to one list so paging, range selection and the detail pager walk the
  // exact rendered order. Sorting stays above; the helper only sections.
  const { flatRows, groupMeta } = useMemo(() => {
    if (groupMode === 'none') {
      const flat = ungrouped(sortedInvoices)
      return { flatRows: flat.rows, groupMeta: flat.meta }
    }
    const grouped =
      groupMode === 'status'
        ? groupRows(sortedInvoices, {
            keyOf: (invoice) => ({ key: statusGroupOf(invoice), label: statusGroupOf(invoice) }),
            order: STATUS_SECTION_ORDER,
          })
        : groupMode === 'customer'
          ? groupRows(sortedInvoices, {
              keyOf: (invoice) => {
                const label = (invoice.customer as { name: string })?.name ?? UNKNOWN_GROUP_KEY
                // Bucket by id, not display name: two customers can share one.
                return { key: invoice.customer_id ?? label, label }
              },
              order: (a, b) => a.label.localeCompare(b.label, 'sv'),
            })
          : groupRows(sortedInvoices, {
              keyOf: (invoice) => {
                const key = (invoice.invoice_date ?? '').slice(0, 7) || UNKNOWN_GROUP_KEY
                return { key, label: key }
              },
              order: (a, b) => b.key.localeCompare(a.key),
            })
    return { flatRows: grouped.rows, groupMeta: grouped.meta }
  }, [groupMode, sortedInvoices])

  // Status sections only earn headers when there is more than one of them;
  // customer/month grouping is an explicit ask, so headers always show.
  const showGroupHeaders = groupMode !== 'none' && (groupMode !== 'status' || groupMeta.size > 1)
  const foldsByCustomer = groupMode === 'customer'
  // The lines on screen: a folded customer is its own row alone, and takes
  // one line of the page as an invoice row does.
  const { lines: visibleLines, total: lineTotal } = listLines(flatRows, {
    headers: showGroupHeaders,
    isFolded: (key) => foldsByCustomer && !openCustomers.has(key),
    limit: visibleCount,
  })
  const visibleRows = visibleLines.flatMap((line) => (line.kind === 'row' ? [line] : []))

  // A customer row's sum: the amounts its invoice rows show (öresavrundning
  // applied, a credit note negative), one figure per currency.
  const customerTotals = useMemo(() => {
    if (groupMode !== 'customer') return new Map<string, Array<{ currency: string; amount: number }>>()
    const amounts = new Map<string, Map<string, number[]>>()
    for (const { row, groupKey } of flatRows) {
      if (groupKey === null) continue
      const currency = isLedgerCurrency(row.currency) ? 'SEK' : String(row.currency)
      const byCurrency = amounts.get(groupKey) ?? new Map<string, number[]>()
      const list = byCurrency.get(currency) ?? []
      list.push(
        getDisplayTotal(
          { ...row, total: Number(row.total) },
          { ore_rounding: oreRounding },
        ).displayed,
      )
      byCurrency.set(currency, list)
      amounts.set(groupKey, byCurrency)
    }
    return new Map(
      [...amounts].map(([key, byCurrency]) => [
        key,
        [...byCurrency].map(([currency, list]) => ({ currency, amount: sumOre(list) })),
      ]),
    )
  }, [flatRows, groupMode, oreRounding])

  // Krona rows say "kr" only while the rows on screen also show another
  // currency, a folded customer's sums included.
  const mixesCurrencies = listMixesCurrencies(
    visibleLines.flatMap((line) =>
      line.kind === 'row'
        ? [line.row.currency]
        : line.folded
          ? (customerTotals.get(line.key) ?? []).map((total) => total.currency)
          : [],
    ),
  )
  const toggleCustomerOpen = (key: string) =>
    setOpenCustomers((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(intlDateLocale(locale), { month: 'long', year: 'numeric' }),
    [locale],
  )
  function groupHeaderLabel(key: string): string {
    const meta = groupMeta.get(key)
    const count = meta?.count ?? 0
    if (groupMode === 'status') {
      if (key === 'drafts') return t('section_drafts', { count })
      if (key === 'unsent') return t('section_unsent', { count })
      if (key === 'awaiting') return t('section_awaiting', { count })
      return t('section_settled', { count })
    }
    if (groupMode === 'month' && key !== UNKNOWN_GROUP_KEY) {
      const label = monthFormatter.format(new Date(`${key}-01T00:00:00`))
      return `${label.charAt(0).toLocaleUpperCase('sv-SE')}${label.slice(1)} (${count})`
    }
    if (key === UNKNOWN_GROUP_KEY) return `${t('group_unknown')} (${count})`
    return `${meta?.label ?? key} (${count})`
  }

  // Detail-pager context: the FULL grouped list (not the visible slice), so
  // prev/next on the detail page can walk past the paging boundary. The
  // list's own address rides along for the invoice's link back here.
  const rememberListContext = () => {
    // A search still resting reaches the address before the row's navigation.
    flushListAddress()
    writeListContext(listContextKey(variant, company?.id), {
      ids: flatRows.map((entry) => entry.row.id),
      href: listHref,
    })
  }

  // The list as it stands, for the way back (invoiceListLastRead): only a
  // complete read with none on its way, under the scope it was read for.
  // Taken when the list unmounts, and kept only when the address it left for
  // is one of its invoices: a row opened in a new tab, or a navigation that
  // never happens, keeps nothing.
  const listAsItStands = useRef<() => { key: string; read: InvoiceListLastRead } | null>(() => null)
  useEffect(() => {
    listAsItStands.current = () => {
      const readFor = rowsReadFor.current
      if (!company || !readFor || isLoading || loadFailed || olderRows !== null) return null
      return {
        key: lastReadKey(company.id, variant, readFor),
        read: { invoices, peppolFailedIds, collectionCases, collectionAttention, registerFacts },
      }
    }
  })
  useEffect(
    () => () => {
      const kept = isRecordPath(window.location.pathname, INVOICE_RECORD_BASE) ? listAsItStands.current() : null
      if (kept) invoiceListLastRead.set(kept.key, kept.read)
    },
    [],
  )

  const tabCounts = useMemo(() => {
    const counts = Object.fromEntries(listTabs.map((tab) => [tab, 0])) as Record<ListTab, number>
    for (const invoice of scopedInvoices) {
      for (const tab of listTabs) {
        if (matchesTab(invoice, tab)) counts[tab] += 1
      }
    }
    return counts
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listTabs/matchesTab only vary with isQuotesList, the collection ids, today and booksLater
  }, [isQuotesList, scopedInvoices, inCollectionIds, collectionAttention, today, booksLater])

  const rotRutCounts = useMemo(() => {
    const counts = Object.fromEntries(ROT_RUT_LIST_FILTERS.map((f) => [f, 0])) as Record<
      RotRutListFilter,
      number
    >
    for (const invoice of searchScopedInvoices) {
      const state = rotRutListStateOf(invoice)
      counts.all += 1
      if (state && state in counts) counts[state as RotRutListFilter] += 1
    }
    return counts
  }, [searchScopedInvoices])

  const resetPaging = () => setVisibleCount(SHOW_MORE_STEP)
  // Another year starts the list from the top (adjusting state during render).
  const [shownYear, setShownYear] = useState(fyPeriod?.id ?? null)
  if ((fyPeriod?.id ?? null) !== shownYear) {
    setShownYear(fyPeriod?.id ?? null)
    resetPaging()
  }
  // Status sections bucket by invoice payment state, which a quote has none of.
  const groupModes: readonly GroupMode[] = isQuotesList
    ? GROUP_MODES.filter((mode) => mode !== 'status')
    : GROUP_MODES

  const updateSort = (column: InvoiceListSortColumn) => {
    setSort((current) => ({
      column,
      direction:
        current?.column === column && current.direction === 'asc' ? 'desc' : 'asc',
    }))
    resetPaging()
  }

  // The view, the grouping and the ROT/RUT filter reach the address through
  // useListViewAddress above (?status=, ?group=, ?rotrut=), replaced in place:
  // filter flips stack no history entries.
  const updateTab = (tab: ListTab) => {
    setActiveTab(tab)
    resetPaging()
  }

  const updateGroup = (mode: GroupMode) => {
    setGroupMode(mode)
    resetPaging()
  }

  const updateRotRut = (filter: RotRutListFilter) => {
    setRotRutFilter(filter)
    resetPaging()
  }

  // Bulk Bokför eligibility. Kontantmetoden books at payment, so no row is
  // bookable. Accrual companies that book at issue book drafts ("Bokför och
  // markera som skickade"); deferred companies (#967) book sent/overdue
  // invoices that lack a verifikat (lib/invoices/awaits-booking.ts).
  const bulkMode: 'issue' | 'deferred' | null =
    accountingMethod !== 'accrual' ? null : deferInvoiceBooking ? 'deferred' : 'issue'
  // Förfallna, collections ready: the checkboxes pick invoices to send to
  // the provider ("Skicka till inkasso (N)") instead of bulk Bokför.
  const collectionsBulk =
    collectionsShown && collectionsAvailability?.start === 'ready' && canWrite && activeTab === 'overdue' && !!collectionsToday
  const showSelection = canWrite && !isQuotesList && (bulkMode !== null || collectionsBulk || canEmail)
  const [showBulkHandover, setShowBulkHandover] = useState(false)

  const isBulkBookable = (invoice: ListInvoice): boolean => {
    if (!bulkMode) return false
    const docType = invoice.document_type || 'invoice'
    if (docType !== 'invoice' || isCreditNoteDocument(invoice)) return false
    if (bulkMode === 'issue') return invoice.status === 'draft'
    return invoiceAwaitsBooking(invoice)
  }
  // The list's send ("Bokför och skicka", "Skicka"), in every booking mode: a
  // draft of a faktura, or an unpaid one, which may have been only marked
  // sent. The way each goes, and whether one already went out, is the send
  // plan's answer (GET /api/invoices/send-plan); this only says which rows
  // offer it. The invoicing role reaches the email send of a draft only
  // (lib/auth/invoicer-role.ts), so it is offered drafts only.
  const isListSendable = (invoice: ListInvoice): boolean => {
    if (!canEmail) return false
    const docType = invoice.document_type || 'invoice'
    if (docType !== 'invoice' || isCreditNoteDocument(invoice)) return false
    if (isInvoicer) return invoice.status === 'draft'
    return ['draft', 'sent', 'overdue'].includes(invoice.status)
  }

  const isBulkSelectable = (invoice: ListInvoice): boolean => {
    if (collectionsBulk && collectionsToday) {
      return bulkSendable(invoice, { today: collectionsToday, openCaseIds: new Set(collectionCases.keys()) })
    }
    return isBulkBookable(invoice) || isListSendable(invoice)
  }

  const selectableInvoices = filteredInvoices.filter(isBulkSelectable)
  // The selection is the selectable invoices of the current tab, filter and
  // search: a row they hide leaves it (useBulkSelection). Ranges walk the
  // rendered rows only: the list is cut at visibleCount, so rows below the
  // fold are not in range.
  const selection = useBulkSelection(
    selectableInvoices.map((inv) => inv.id),
    {
      rangeIds: visibleRows
        .filter((entry) => isBulkSelectable(entry.row))
        .map((entry) => entry.row.id),
    },
  )
  const { selectedIds, toggle: toggleSelect } = selection
  // A selection made for one action never carries over to the other
  // (adjust-state-during-render: the mode flips with the view or the read).
  const [selectionForCollections, setSelectionForCollections] = useState(collectionsBulk)
  if (selectionForCollections !== collectionsBulk) {
    setSelectionForCollections(collectionsBulk)
    selection.clear()
  }

  // The tick on a customer row takes every invoice of that customer the
  // view can act on, folded or below "Visa fler" alike; a second tick on a
  // full customer drops them again.
  const customerSelectableIds = new Map<string, string[]>()
  if (showSelection && groupMode === 'customer') {
    for (const { row, groupKey } of flatRows) {
      if (groupKey === null || !isBulkSelectable(row)) continue
      const ids = customerSelectableIds.get(groupKey)
      if (ids) ids.push(row.id)
      else customerSelectableIds.set(groupKey, [row.id])
    }
  }
  const toggleCustomerSelection = (ids: readonly string[]) => {
    if (ids.every((id) => selectedIds.has(id))) selection.deselect(ids)
    else selection.selectOnly([...selectedIds, ...ids])
  }

  const selectedInvoices = invoices.filter((inv) => selectedIds.has(inv.id))
  // Each action takes the ticked rows it applies to: a ticked invoice only
  // marked sent is no draft to book, and a booked one can still be sent.
  const selectedBookable = selectedInvoices.filter(isBulkBookable)
  const selectedDraftCount = selectedBookable.filter((inv) => inv.status === 'draft').length
  const selectedSentCount = selectedBookable.length - selectedDraftCount
  const selectedSendable = selectedInvoices.filter(isListSendable)

  async function handleBulkBook() {
    const ids = selectedBookable.map((inv) => inv.id)
    if (ids.length === 0) return
    setIsBulkBooking(true)
    try {
      const res = await fetch('/api/invoices/bulk-book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(getErrorMessage(json, { statusCode: res.status }))
      // A batch a company switch in another tab stopped part-way: the tab
      // guard checks which company is active and raises its dialog.
      noteActiveCompanyChanged(json.data?.stopped)

      const summary = json.data?.summary as { booked: number; failed: number } | undefined
      const results = (json.data?.results ?? []) as Array<{ id: string; status: string; error?: string }>
      const failedResults = results.filter((r) => r.status === 'failed')

      // One aggregate toast (TOAST_LIMIT is 1), never per-row. It names the
      // invoices that failed (number, or the customer for a draft without
      // one), and those stay selected below, so the user can tell which.
      if (summary && summary.failed > 0) {
        const byId = new Map(invoices.map((inv) => [inv.id, inv]))
        const named = failedResults.slice(0, 3).map((r) => {
          const inv = byId.get(r.id)
          const customer = (inv?.customer as { name: string } | null)?.name ?? null
          const label = inv?.invoice_number ?? (customer ? t('bulk_book_failed_draft_label', { customer }) : null)
          if (!label) return r.error ?? ''
          return r.error ? `${label}: ${r.error}` : `${label}.`
        })
        toast({
          title: t('bulk_book_partial_title'),
          description: [
            t('bulk_book_partial_description', {
              booked: summary.booked,
              failed: summary.failed,
            }),
            ...named,
            failedResults.length > 3 ? t('bulk_book_failed_more', { count: failedResults.length - 3 }) : '',
          ]
            .filter(Boolean)
            .join(' '),
          variant: 'destructive',
        })
      } else {
        toast({
          title: t('bulk_book_success_title'),
          description: t('bulk_book_success_description', {
            count: summary?.booked ?? ids.length,
          }),
        })
      }
      setShowBulkBookConfirm(false)
      // Only the booked rows leave the selection: the failed ones stay ticked
      // so they can be found, fixed and booked again, and so do the ticked
      // rows Bokför does not take.
      selection.deselect(failedResults.length > 0 ? results.filter((r) => r.status === 'booked').map((r) => r.id) : ids)
      fetchInvoices()
    } catch (err) {
      toast({
        title: t('bulk_book_failed_title'),
        description: getErrorMessage(err),
        variant: 'destructive',
      })
    } finally {
      setIsBulkBooking(false)
    }
  }

  // No quote at all, in any year: the first-time EmptyState below stands
  // alone, with no toolbar, as there is nothing to filter (design.md
  // convention 17). A view or a search without hits keeps the toolbar, so
  // the filter can be cleared. The same test as that EmptyState's.
  const noQuotesYet =
    isQuotesList && !isLoading && !loadFailed && !searchTerm && invoices.length === 0 && !registerFacts?.anyRow

  // The toolbar's views: segments first, the rest behind the Status picker.
  const segmentTabs: readonly ListTab[] = isQuotesList
    ? QUOTE_LIST_SEGMENT_TABS
    : invoiceListSegmentTabs(collectionsShown, booksLater)
  const pickerTabs: ListTab[] = isQuotesList
    ? statusPickerTabs(listTabs, segmentTabs)
    : statusPickerTabs<ListTab>(
        visibleInvoiceListTabs(INVOICE_LIST_TABS, companySettings, activeTab as InvoiceListTab),
        segmentTabs,
      )
        // "Hos inkasso" only once something is there (or it is the view in use).
        .filter((tab) => tab !== 'collections' || inCollectionIds.size > 0 || collectionAttention.all.size > 0 || activeTab === 'collections')
        // "Kundförlust" likewise only once an invoice is written off.
        .filter((tab) => tab !== 'written_off' || tabCounts.written_off > 0 || activeTab === 'written_off')
        // "Ej bokförda" only where invoices are booked in a separate step.
        .filter((tab) => tab !== 'unbooked' || booksLater || activeTab === 'unbooked')

  const createOptions: SplitButtonOption[] = [
    {
      key: 'faktura',
      label: t('new_invoice'),
      icon: PlusIcon,
      description: t('create_invoice_desc'),
      disabled: !canWrite,
      disabledTitle: t('viewer_disabled_tooltip'),
      onSelect: () => openNewInvoice(),
    },
    ...(proformaEnabled
      ? [
          {
            key: 'proforma',
            label: t('create_proforma'),
            icon: DocumentIcon,
            description: t('create_proforma_desc'),
            disabled: !canWrite,
            disabledTitle: t('viewer_disabled_tooltip'),
            onSelect: () => openNewProforma(),
          } satisfies SplitButtonOption,
        ]
      : []),
    ...(recurringEnabled
      ? [
          {
            key: 'aterkommande',
            label: t('create_recurring'),
            icon: ArrowPathRoundedSquareIcon,
            description: t('create_recurring_desc'),
            onSelect: () => router.push('/invoices/recurring?new=1'),
          } satisfies SplitButtonOption,
        ]
      : []),
    ...(selfBillingEnabled
      ? [
          {
            key: 'sjalvfaktura',
            label: t('create_self'),
            icon: DocumentArrowUpIcon,
            description: t('create_self_desc'),
            disabled: !canWrite,
            disabledTitle: t('viewer_disabled_tooltip'),
            onSelect: () => openNewSelfBilled(),
          } satisfies SplitButtonOption,
        ]
      : []),
  ]

  // One derivable status chip per row (concept scene 15). Doc-type markers
  // (proforma/följesedel/självfaktura) only appear in views where the type
  // isn't already implied.
  // The row's own status line is shared with the customer card
  // (lib/invoices/status-display.ts invoiceRowStatus); the list adds what
  // only it knows: a collection case and a failed Peppol delivery.
  function statusDescriptor(invoice: ListInvoice): RowStatusDescriptor {
    const row = invoiceRowStatus(invoice, today)
    const inPaymentFlow = row.kind === 'partially_paid' || row.kind === 'overdue' || row.kind === 'sent' || row.kind === 'unknown'
    if (inPaymentFlow) {
      // An open collection case: where the provider has the invoice outranks
      // the overdue count (chips mark exceptions; an invoice with a case is one).
      const collectionCase = collectionCases.get(invoice.id)
      const collectionKind = collectionCase ? collectionChipKind(collectionCase.stage) : null
      if (collectionCase && collectionKind) {
        const words = providerWords(collectionCase.displayName, locale === 'en' ? 'en' : 'sv')
        return {
          label: capitalizeFirst(tCollections(CHIP_LABEL_KEYS[collectionKind], words)),
          exception: true,
          variant: CHIP_VARIANTS[collectionKind],
        }
      }
      // A refused handover on an invoice still owed: the Att göra row's item.
      if (collectionAttention.failed.has(invoice.id)) {
        return { label: tCollections('chip_failed'), exception: true, variant: 'destructive' }
      }
      // Issued, and the Peppol network did not take it: the likely reason it is
      // unpaid outranks the overdue count.
      if (row.kind !== 'partially_paid' && peppolFailedIds.has(invoice.id)) {
        return { label: t('status_peppol_failed'), exception: true, variant: 'destructive' }
      }
    }
    if (!row.labelKey) return { label: invoice.status }
    const values = row.values && 'date' in row.values ? { date: formatDate(row.values.date) } : row.values
    return { label: t(row.labelKey, values), exception: row.chip !== null, variant: row.chip ?? undefined }
  }

  function rotRutDescriptor(state: NonNullable<RotRutListState>): RowStatusDescriptor {
    const variant = ROT_RUT_EXCEPTION_VARIANT[state]
    return { label: t(ROT_RUT_STATE_LABEL_KEYS[state]), exception: variant !== undefined, variant }
  }

  return (
    <div className="space-y-8">
      {/* Page header (concept scene 15): title + invoice actions */}
      <PageHeader
        title={t(isQuotesList ? 'title_quotes' : 'title')}
        meta={reskontraTie ? <ReskontraTieSentence tie={reskontraTie} ledger="customer" /> : undefined}
        reserveMeta={reskontraExpected && !isQuotesList && !isInvoicer}
        action={<>
          {isQuotesList ? (
            // One way to make a quote, so a plain button: no modes to remember.
            <Button size="toolbar"
              type="button"
              onClick={openNewQuote}
              disabled={!canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              <PlusIcon className="h-4 w-4" />
              {t('create_quote')}
            </Button>
          ) : (
            <SplitButton
              key={uiStateLoaded ? 'loaded' : 'initial'}
              persistKey="invoices"
              initialModeKey={resolveInitialMode(uiState, 'invoices', CREATE_MODES, 'faktura')}
              options={createOptions}
            />
          )}
      </>} />

      {/* Toolbar (V7 list toolbars): the view segments first (at most five,
          Alla last), the remaining status views in the Status picker, then
          the filters; sök and Mer at the right end. The year is the
          sidebar's. A view has one door: segment or picker, never both. */}
      <div className={cn('flex flex-wrap items-center gap-2', noQuotesYet && 'hidden')}>
        {/* The segments scroll sideways on a phone instead of pushing the page wide. */}
        <div className="max-w-full overflow-x-auto rounded-lg">
          <SegmentedControl<ListTab>
            aria-label={t('status_picker_aria')}
            className="whitespace-nowrap"
            // A picker view is active: no segment is selected.
            value={activeTab}
            onChange={(next) => updateTab(next)}
            options={segmentTabs.map((tab) => ({
              value: tab,
              label: t(TAB_LABEL_KEYS[tab]),
              // Not known until the list is read: a 0 then would be a claim.
              count: isLoading || loadFailed ? undefined : tabCounts[tab],
            }))}
          />
        </div>
        {pickerTabs.length > 0 && (
          <ContextPicker
            value={activeTab}
            onChange={(id) => updateTab(id as ListTab)}
            ariaLabel={t('status_picker_aria')}
            triggerLabel={
              segmentViewActive(activeTab, segmentTabs)
                ? t('status_picker_label')
                : tabCounts[activeTab] > 0
                  ? `${t(TAB_LABEL_KEYS[activeTab])} · ${tabCounts[activeTab]}`
                  : t(TAB_LABEL_KEYS[activeTab])
            }
            items={pickerTabs.map((tab) => ({
              id: tab,
              label: t(TAB_LABEL_KEYS[tab]),
              annotation: tabCounts[tab] > 0 ? String(tabCounts[tab]) : undefined,
            }))}
          />
        )}
        {showRotRut && (
          <ContextPicker
            value={rotRutFilter}
            onChange={(id) => updateRotRut(id as RotRutListFilter)}
            ariaLabel={t('rot_rut_filter_aria')}
            triggerLabel={
              rotRutFilter !== 'all' && rotRutCounts[rotRutFilter] > 0
                ? `${t('rot_rut_filter_label')} · ${t(rotRutFilterLabelKey(rotRutFilter))} · ${rotRutCounts[rotRutFilter]}`
                : `${t('rot_rut_filter_label')} · ${t(rotRutFilterLabelKey(rotRutFilter))}`
            }
            items={ROT_RUT_LIST_FILTERS.map((filter) => ({
              id: filter,
              label: t(rotRutFilterLabelKey(filter)),
              annotation:
                filter !== 'all' && rotRutCounts[filter] > 0 ? String(rotRutCounts[filter]) : undefined,
            }))}
          />
        )}
        <ToolbarSearch
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
          placeholder={t(isQuotesList ? 'search_placeholder_quotes' : 'search_placeholder')}
          value={searchTerm}
          onChange={(e) => {
            setSearchTerm(e.target.value)
            resetPaging()
          }}
        />
        {/* Mer: the rare ways out of the list (reminders, ROT/RUT payout,
            late payment interest, recurring) and the row grouping. They used
            to sit as outline buttons in the top bar beside the primary. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="toolbar" aria-label={t('group_picker_aria')}>
              {tCommon('more')}
              <ChevronDownIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            {reminders.entry === 'status' && (
              <DropdownMenuItem onSelect={reminders.openSheet}>
                <BellAlertIcon className="h-4 w-4" />
                {tReminders('status_control')}
              </DropdownMenuItem>
            )}
            {!isQuotesList && recurringEnabled && (
              <DropdownMenuItem onSelect={() => router.push('/invoices/recurring')}>
                <ArrowPathRoundedSquareIcon className="h-4 w-4" />
                {t('recurring_list')}
              </DropdownMenuItem>
            )}
            {showRotRutAction && (
              // Begäran, beslut, utbetalning and nekat belopp have their own page.
              <DropdownMenuItem onSelect={() => router.push('/invoices/rot-rut')}>
                <DocumentArrowDownIcon className="h-4 w-4" />
                {t('rot_rut_payout_action')}
              </DropdownMenuItem>
            )}
            {showLateInterestAction && (
              <DropdownMenuItem onSelect={() => router.push('/invoices/late-payment-interest')}>
                <PercentBadgeIcon className="h-4 w-4" />
                {t('late_interest_action')}
              </DropdownMenuItem>
            )}
            {(reminders.entry === 'status' || (!isQuotesList && recurringEnabled) || showRotRutAction || showLateInterestAction) && (
              <DropdownMenuSeparator />
            )}
            <DropdownMenuLabel>{t('group_by')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={groupMode} onValueChange={(v) => updateGroup(v as GroupMode)}>
              {groupModes.map((mode) => (
                <DropdownMenuRadioItem key={mode} value={mode}>
                  {t(GROUP_LABEL_KEYS[mode])}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Coverage boundary (convention 6: one page-domain attn line). Shown
          only when posted AR verifikat predate covers_from, the date from
          which the register is complete: the list is then silently
          incomplete for that period. Quotes are never booked, so the
          Offerter list does not carry it. */}
      {/* A failed refetch takes the place of the softer coverage line:
          one attention line per page. */}
      {loadFailed && invoices.length > 0 ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchInvoices() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      ) : (
        // With the rows, not before them: it moved the list's skeleton.
        !isLoading &&
        !isQuotesList &&
        registerCoverage &&
        (registerCoverage.covers_from === null || registerCoverage.has_pre_register_invoices) && (
          <p className="attn text-xs">
            {registerCoverage.covers_from === null
              ? t('coverage_not_checked')
              : t('coverage_notice', { date: formatDate(registerCoverage.covers_from) })}
          </p>
        )
      )}

      {/* The newest rows are usable at once; say that the counts and a
          search do not cover the older ones yet, or that they never came. */}
      {olderRows === 'loading' && (
        <p className="text-xs text-muted-foreground" role="status">
          {t('loading_older', { count: invoices.length })}
        </p>
      )}
      {olderRows === 'failed' && !loadFailed && (
        <AttnLine action={{ label: t('older_load_retry'), onClick: () => void fetchInvoices() }}>
          {t('older_load_failed', { count: invoices.length })}
        </AttnLine>
      )}

      {/* The reminder offer is this page's attention line; a failed load's
          line takes its place (convention 6: one per page). */}
      {reminders.offerShown && canWrite && !loadFailed && olderRows !== 'failed' && (
        <RemindersOfferRow count={reminders.offerCount} onOpen={reminders.openSheet} onDismiss={reminders.dismiss} />
      )}

      {/* Bulkbar: appears once anything is selected (supplier-invoices shape). */}
      <BulkSelectionBar
        selection={selection}
        selectableCount={selectableInvoices.length}
        countLabel={t('bulkbar_selected', { count: selectedIds.size })}
        selectAllLabel={t('bulk_select_all', { count: selectableInvoices.length })}
        clearLabel={t('bulk_clear')}
      >
        {collectionsBulk ? (
          <Button onClick={() => setShowBulkHandover(true)}>
            {tCollections('bulk_send', { count: selectedIds.size })}
          </Button>
        ) : (
          <>
            {selectedBookable.length > 0 && (
              <Button onClick={() => setShowBulkBookConfirm(true)}>
                {bulkMode === 'issue'
                  ? t('bulk_book_and_send_action', { count: selectedBookable.length })
                  : t('bulk_book_action', { count: selectedBookable.length })}
              </Button>
            )}
            {selectedSendable.length > 0 && (
              <Button
                variant={selectedBookable.length > 0 ? 'outline' : 'default'}
                onClick={() =>
                  setBulkSendInvoices(
                    selectedSendable.map((inv) => ({
                      id: inv.id,
                      invoiceNumber: inv.invoice_number,
                      customerName: (inv.customer as { name: string } | null)?.name ?? null,
                      invoiceDate: inv.invoice_date,
                      // The amount the row shows (öresavrundning applied).
                      shownAmount: getDisplayTotal(
                        { ...inv, total: Number(inv.total) },
                        { ore_rounding: oreRounding },
                      ).displayed,
                      currency: inv.currency,
                    })),
                  )
                }
              >
                {bulkMode === 'issue' && selectedSendable.every((inv) => inv.status === 'draft')
                  ? t('bulk_send_action', { count: selectedSendable.length })
                  : t('bulk_send_action_plain', { count: selectedSendable.length })}
              </Button>
            )}
          </>
        )}
      </BulkSelectionBar>

      {activeTab === 'collections' && !isQuotesList && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1 text-xs text-muted-foreground">
          <span>
            {capitalizeFirst(
              tCollections(
                'collections_view_heading',
                providerWords(collectionsAvailability?.displayName ?? null, locale === 'en' ? 'en' : 'sv'),
              ),
            )}
          </span>
          <Link href="/invoices/settlements" className={QUIET_LINK_CLASS}>
            {tCollections('settlements_link')}
          </Link>
        </div>
      )}

      {isLoading ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-12' },
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-20', cell: 'hidden sm:table-cell', right: true },
            { bar: 'w-20', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadFailed && invoices.length === 0 ? (
        <LoadError
          title={t(isQuotesList ? 'quotes_load_failed_title' : 'load_failed_title')}
          onRetry={() => void fetchInvoices()}
        />
      ) : filteredInvoices.length === 0 ? (
        searchTerm ? (
          <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
            <span data-ph-mask="">
              {t(isQuotesList ? 'no_search_results_quotes_description' : 'no_search_results_description', {
                term: searchTerm,
              })}
            </span>
            <Button
              variant="link"
              onClick={() => {
                setSearchTerm('')
                resetPaging()
              }}
            >
              {tCommon('clear_search')}
            </Button>
          </div>
        ) : invoices.length === 0 && !isQuotesList && !registerFacts?.anyRow ? (
          <div className="animate-fade-in">
            <StartCard
              card="venice"
              layout="center"
              title={tStart('invoices_title')}
              body={tStart('invoices_body')}
              primary={{ label: tStart('invoices_primary'), href: '/import?mode=migration' }}
              secondary={canWrite ? { label: tStart('invoices_secondary'), onClick: openNewInvoice } : undefined}
            />
          </div>
        ) : invoices.length === 0 && isQuotesList && !registerFacts?.anyRow ? (
          // No quotes at all: the first-time state with the one way to make one.
          <EmptyState
            icon={DocumentTextIcon}
            title={t('quotes_empty_title')}
            description={t('quotes_empty_description')}
            actionLabel={canWrite ? t('create_quote') : undefined}
            onAction={canWrite ? openNewQuote : undefined}
          />
        ) : invoices.length === 0 && emptyYear ? (
          // Nothing in the chosen räkenskapsår, rows in others: name the year
          // and offer the current one, never "try another tab".
          <FiscalYearEmpty
            offer={emptyYear}
            icon={<DocumentTextIcon className="h-5 w-5" />}
            title={(year) => t(isQuotesList ? 'quotes_empty_year_title' : 'empty_year_title', { year })}
            description={t(isQuotesList ? 'quotes_empty_year_description' : 'empty_year_description')}
            onScopeChange={resetPaging}
          />
        ) : rotRutFilter !== 'all' && searchScopedInvoices.some((invoice) => matchesTab(invoice, activeTab)) ? (
          // The Skattereduktion filter hides them, so clearing it is the way on.
          <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
            <span>{t('rot_rut_filter_empty', { filter: t(rotRutFilterLabelKey(rotRutFilter)) })}</span>
            <Button
              variant="link"
              onClick={() => {
                setRotRutFilter('all')
                resetPaging()
              }}
            >
              {t('rot_rut_filter_clear')}
            </Button>
          </div>
        ) : (
          <DataListEmpty
            icon={<DocumentTextIcon className="h-5 w-5" />}
            title={t(
              isQuotesList
                ? 'no_quotes_title'
                : activeTab === 'unsent'
                  ? 'no_unsent_title'
                  : activeTab === 'unbooked'
                    ? 'no_unbooked_title'
                    : 'no_category_title',
            )}
            // "Byt vy" only means something from a view narrower than Alla.
            description={
              isQuotesList && activeTab === 'all'
                ? undefined
                : t(
                    isQuotesList
                      ? 'no_quotes_description'
                      : activeTab === 'unsent'
                        ? 'no_unsent_description'
                        : activeTab === 'unbooked'
                          ? 'no_unbooked_description'
                          : 'no_category_description',
                  )
            }
          />
        )
      ) : (
        <div className="@container -mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                {showSelection && (
                  <th className={cn(TH_CLASS, 'w-[26px] !pl-1')} aria-hidden="true"></th>
                )}
                <SortableTh
                  label={t('th_nr')}
                  direction={sort?.column === 'number' ? sort.direction : null}
                  onSort={() => updateSort('number')}
                />
                <SortableTh
                  label={t('th_customer')}
                  className="w-full"
                  direction={sort?.column === 'customer' ? sort.direction : null}
                  onSort={() => updateSort('customer')}
                />
                {showInvoiceDate && (
                  <SortableTh
                    label={t('th_invoice_date')}
                    className={cn('text-right', INVOICE_DATE_COLUMN_CLASS)}
                    align="right"
                    direction={sort?.column === 'invoice_date' ? sort.direction : null}
                    onSort={() => updateSort('invoice_date')}
                  />
                )}
                <SortableTh
                  label={t(isQuotesList ? 'th_valid_until' : 'th_due')}
                  className="hidden text-right sm:table-cell"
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
                {showRotRut && (
                  <th className={cn(TH_CLASS, 'whitespace-nowrap')}>{t('th_rot_rut')}</th>
                )}
                <SortableTh
                  label={t('th_status')}
                  direction={sort?.column === 'status' ? sort.direction : null}
                  onSort={() => updateSort('status')}
                >
                  {/* The extra column, chosen per person: on the table it
                      changes, as on Leverantörsfakturor and Transaktioner,
                      and only where the column has room. */}
                  {!isQuotesList && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className={cn(
                            '-my-2 ml-2 align-middle text-muted-foreground hover:text-foreground',
                            INVOICE_DATE_CHOOSER_CLASS,
                          )}
                          aria-label={t('columns_button')}
                          title={t('columns_button')}
                        >
                          <AdjustmentsHorizontalIcon className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-[12rem]">
                        <DropdownMenuLabel>{t('columns_label')}</DropdownMenuLabel>
                        <DropdownMenuItem onSelect={(e) => e.preventDefault()} onClick={toggleInvoiceDate}>
                          <CheckIcon className={cn('h-4 w-4', showInvoiceDate ? 'opacity-100' : 'opacity-0')} />
                          {t('th_invoice_date')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </SortableTh>
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {visibleLines.map((line, index) => {
                if (line.kind === 'header' && foldsByCustomer) {
                  // The customer row: the customer, how many invoices, their
                  // sum, a tick for all of them, and a click folds them out.
                  const key = line.key
                  const open = !line.folded
                  const ids = customerSelectableIds.get(key) ?? []
                  const ticked = ids.filter((id) => selectedIds.has(id)).length
                  const meta = groupMeta.get(key)
                  const name = key === UNKNOWN_GROUP_KEY ? t('group_unknown') : (meta?.label ?? key)
                  const totals = customerTotals.get(key) ?? []
                  return (
                    <tr
                      key={`customer-${key}`}
                      className={cn(
                        'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                        ticked > 0 && ticked === ids.length && 'bg-secondary/40',
                      )}
                      onClick={() => toggleCustomerOpen(key)}
                    >
                      {showSelection && (
                        <td
                          className={cn(TD_CLASS, 'w-[26px] !pl-1 py-[9px] select-none')}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {ids.length > 0 && (
                            <RowSelectCheckbox
                              checked={ticked === 0 ? false : ticked === ids.length ? true : 'indeterminate'}
                              revealed={selectedIds.size > 0}
                              onCheckedChange={() => toggleCustomerSelection(ids)}
                              aria-label={t('bulk_select_customer', { customer: name })}
                            />
                          )}
                        </td>
                      )}
                      <td colSpan={2} className={cn(TD_CLASS, 'max-w-0 w-full')}>
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleCustomerOpen(key)
                          }}
                          className="flex max-w-full items-center gap-1.5 rounded-sm text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                        >
                          <ChevronRightIcon
                            className={cn(
                              'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
                              open && 'rotate-90',
                            )}
                            aria-hidden="true"
                          />
                          <span className="truncate" title={name}>
                            {name}
                          </span>
                          <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
                            ({meta?.count ?? 0})
                          </span>
                        </button>
                      </td>
                      {showInvoiceDate && <td className={cn(TD_CLASS, INVOICE_DATE_COLUMN_CLASS)} />}
                      <td className={cn(TD_CLASS, 'hidden sm:table-cell')} />
                      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right font-medium tabular-nums rr-mask')}>
                        {totals
                          .map((total) =>
                            formatRowAmount(total.amount, total.currency, {
                              listMixesCurrencies: mixesCurrencies || totals.length > 1,
                            }),
                          )
                          .join(' · ')}
                      </td>
                      {showRotRut && <td className={TD_CLASS} />}
                      <td className={TD_CLASS} />
                    </tr>
                  )
                }
                if (line.kind === 'header') {
                  return (
                    <tr key={`group-${line.key}`} data-no-stagger>
                      <td
                        colSpan={(showSelection ? 6 : 5) + (showRotRut ? 1 : 0) + (showInvoiceDate ? 1 : 0)}
                        className={cn(
                          'border-b-hairline px-1 pb-1.5 text-xs font-medium text-muted-foreground',
                          index === 0 ? 'pt-4' : 'pt-6',
                        )}
                      >
                        {groupHeaderLabel(line.key)}
                      </td>
                    </tr>
                  )
                }
                const invoice = line.row
                const status = statusDescriptor(invoice)
                const rotRutState = showRotRut ? rotRutListStateOf(invoice) : null
                const isCreditNote = isCreditNoteDocument(invoice)
                const docType = invoice.document_type || 'invoice'
                const displayedTotal = getDisplayTotal(
                  { ...invoice, total: Number(invoice.total) },
                  { ore_rounding: oreRounding },
                ).displayed
                const number = invoice.is_self_billed
                  ? invoiceDisplayNumber(invoice)
                  : invoice.invoice_number
                const marking = invoice.invoice_marking?.trim() || null
                // Doc-type marker only where the view doesn't already imply it.
                const typeMarker =
                  activeTab === 'all' && !isQuotesList
                    ? docType === 'proforma'
                      ? t('badge_proforma')
                      : docType === 'delivery_note'
                        ? t('badge_delivery_note')
                        : invoice.is_self_billed
                          ? t('badge_self_billed')
                          : null
                    : null
                // Beside the status, not in its place: an overdue invoice can
                // be unbooked too. Not where the view already says it.
                const unbookedMark = activeTab !== 'unbooked' && isUnbookedInList(invoice, { booksLater })
                return (
                  <tr
                    key={invoice.id}
                    className={cn(
                      'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                      ROW_TONE_CLASS[invoiceRowTone(invoice, today)],
                      selectedIds.has(invoice.id) && 'bg-secondary/40',
                    )}
                    onClick={() => {
                      rememberListContext()
                      router.push(`/invoices/${invoice.id}`)
                    }}
                    // The whole row opens the invoice, so the press warms its
                    // route as the number link does on hover: the click that
                    // follows lands on the skeleton at once.
                    onMouseDown={() => router.prefetch(`/invoices/${invoice.id}`)}
                    onTouchStart={() => router.prefetch(`/invoices/${invoice.id}`)}
                  >
                    {/* Hover-revealed selection checkbox (supplier-invoices shape). */}
                    {showSelection && (
                      <td
                        className={cn(TD_CLASS, 'w-[26px] !pl-1 py-[9px] select-none')}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isBulkSelectable(invoice) && (
                          <RowSelectCheckbox
                            checked={selectedIds.has(invoice.id)}
                            revealed={selectedIds.size > 0}
                            onClick={(e) => {
                              shiftHeld.current = e.shiftKey
                            }}
                            onCheckedChange={() => toggleSelect(invoice.id, shiftHeld.current)}
                            aria-label={t('bulk_select_row')}
                          />
                        )}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums')}>
                      <IntentLink
                        href={`/invoices/${invoice.id}`}
                        className="hover:underline"
                        onClick={(e) => {
                          e.stopPropagation()
                          rememberListContext()
                        }}
                      >
                        {number ?? '·'}
                      </IntentLink>
                    </td>
                    <td className={cn(TD_CLASS, 'max-w-0 w-full')}>
                      <span className="block truncate" title={(invoice.customer as { name: string })?.name ?? undefined}>
                        {(invoice.customer as { name: string })?.name ?? '-'}
                      </span>
                      {/* What the invoice is about, so several invoices to the
                          same customer tell apart without opening each one. */}
                      {marking && (
                        <span className="block truncate text-xs text-muted-foreground" title={marking}>
                          {marking}
                        </span>
                      )}
                      {/* An imported credit note lands settled whatever was
                          still open on it, so without this line one paid back
                          in part reads like one paid back in full. */}
                      {invoice.credit_open_at_import ? (
                        <span className="block text-xs tabular-nums text-muted-foreground rr-mask">
                          {t('credit_open_at_import', {
                            amount: formatCurrency(Number(invoice.credit_open_at_import), invoice.currency),
                          })}
                        </span>
                      ) : null}
                    </td>
                    {showInvoiceDate && (
                      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right date-figures text-muted-foreground', INVOICE_DATE_COLUMN_CLASS)}>
                        {formatDate(invoice.invoice_date)}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right date-figures text-muted-foreground sm:table-cell')}>
                      {docType === 'quote'
                        ? invoice.valid_until
                          ? formatDate(invoice.valid_until)
                          : ''
                        : invoice.due_date && !isCreditNote && invoice.status !== 'draft'
                          ? formatDate(invoice.due_date)
                          : ''}
                    </td>
                    <td
                      className={cn(
                        TD_CLASS,
                        'whitespace-nowrap text-right tabular-nums rr-mask',
                        isCreditNote && 'text-destructive',
                      )}
                      title={
                        invoice.currency !== 'SEK' && invoice.total_sek
                          ? // The krona figure of a foreign-currency row: always "kr".
                            formatRowAmount(Number(invoice.total_sek), 'SEK', { listMixesCurrencies: true })
                          : undefined
                      }
                    >
                      {formatRowAmount(displayedTotal, invoice.currency, { listMixesCurrencies: mixesCurrencies })}
                    </td>
                    {showRotRut && (
                      <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                        {rotRutState && <RowStatus status={rotRutDescriptor(rotRutState)} />}
                      </td>
                    )}
                    <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5',
                          // A phone has no room for both side by side: the overdue chip would be cut.
                          unbookedMark && 'max-sm:flex-col max-sm:items-start max-sm:gap-0.5',
                        )}
                      >
                        {typeMarker && (
                          <Badge variant="outline" className="font-normal">
                            {typeMarker}
                          </Badge>
                        )}
                        {unbookedMark && <Badge variant="warning">{t('badge_unbooked')}</Badge>}
                        <RowStatus status={status} />
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {!isLoading && (
        <ShowMoreFooter
          shown={visibleCount}
          total={lineTotal}
          onMore={() => setVisibleCount((count) => count + SHOW_MORE_STEP)}
        />
      )}

      {/* Confirm-before-posting (convention 10): bulk Bokför writes immutable
          verifikat, so describe the outcome first. */}
      <ConfirmationDialog
        open={showBulkBookConfirm}
        onOpenChange={(open) => {
          if (!isBulkBooking) setShowBulkBookConfirm(open)
        }}
        onConfirm={handleBulkBook}
        isSubmitting={isBulkBooking}
        title={t('bulk_book_confirm_title', { count: selectedBookable.length })}
        warningText={t('bulk_book_confirm_warning')}
        confirmLabel={t('bulk_book_confirm_label')}
      >
        <div className="space-y-2 text-sm">
          {selectedDraftCount > 0 && (
            <p>{t('bulk_book_breakdown_drafts', { count: selectedDraftCount })}</p>
          )}
          {selectedSentCount > 0 && (
            <p>{t('bulk_book_breakdown_sent', { count: selectedSentCount })}</p>
          )}
        </div>
      </ConfirmationDialog>

      {/* "Bokför och skicka", "Skicka": each ticked invoice goes the way its
          customer card says, through its own send route; the dialog lists the
          way of each before anything goes out, and what came of each after. */}
      {bulkSendInvoices && (
        <BulkSendInvoicesDialog
          open
          onOpenChange={(open) => {
            if (!open) setBulkSendInvoices(null)
          }}
          invoices={bulkSendInvoices}
          booksAtIssue={bulkMode === 'issue'}
          onCompanyChanged={noteActiveCompanyChanged}
          onDone={(sentIds) => {
            // What went out leaves the selection; the rest stays ticked so it can be found and fixed.
            selection.deselect(sentIds)
            void fetchInvoices()
          }}
        />
      )}

      {/* "Skicka till inkasso (N)": each ticked invoice with its bank check
          and first step; the ones that need a person are held with why. */}
      {collectionsBulk && collectionsAvailability && showBulkHandover && (
        <BulkHandoverDialog
          open={showBulkHandover}
          onOpenChange={setShowBulkHandover}
          invoices={selectedInvoices.map((inv) => ({
            id: inv.id,
            invoiceNumber: inv.invoice_number,
            customerName: (inv.customer as { name: string } | null)?.name ?? null,
            currency: inv.currency,
          }))}
          displayName={collectionsAvailability.displayName}
          sandbox={collectionsAvailability.sandbox}
          onDone={() => {
            selection.clear()
            void fetchInvoices()
          }}
        />
      )}

      {reminders.sheet.open && <TurnOnRemindersSheet {...reminders.sheet} />}
    </div>
  )
}
