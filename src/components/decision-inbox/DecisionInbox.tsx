'use client'

import { Suspense, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { useNavClickTo } from '@/components/dashboard/nav-click'
import { PROPOSALS_READ, useNextStepRows } from '@/components/bookkeeping/use-next-step-rows'
import type { FocusMotion } from '@/components/inkorg/InkorgFocus'
import { RemoveSeveralBar } from '@/components/inkorg/RemoveSeveralBar'
import { RemovedItemsLink } from '@/components/inkorg/RemovedItems'
import { UnsavedArrivalsLine } from '@/components/inkorg/UnsavedArrivalsLine'
import { useFocusActions } from '@/components/inkorg/use-focus-actions'
import { KallorFirstRun } from '@/components/kallor/KallorFirstRun'
import { SigningPromptDialog, type SigningPrompt } from '@/components/pending-operations/approval-outcome'
import {
  NO_APPROVAL_RESULTS,
  clearFailure,
  failureSentence,
  recordFailure,
  recordFailures,
  type ApprovalFailure,
  type ApprovalResults,
} from '@/components/pending-operations/approval-results'
import { useBulkApproval } from '@/components/pending-operations/bulk/use-bulk-approval'
import { usePublishInboxCount } from '@/components/dashboard/need-count'
import { usePublishInboxPlaces } from '@/components/dashboard/inbox-places'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { removalCanBePutBack } from '@/lib/documents/inbox-item-state'
import { isEditableTarget, isOverlayBlocking } from '@/lib/hooks/detail-pager-guards'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import { offersRemoval, type InkorgStartable } from '@/lib/inkorg/decision'
import { mailProviderOf, sourceKeyOf } from '@/lib/inkorg/items'
import { focusAfterChange, focusKeyAction, neighbour } from '@/lib/inkorg/focus'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import { TX_SORT_COLUMNS } from '@/lib/lists/list-sort'
import { LIST_SEARCH_KEY, listSortKeys, readListSearch, readListSort } from '@/lib/navigation/list-view-query'
import { IGNORED_ROWS_HREF } from '@/lib/transactions/history-filter'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { ReadyMatch } from '@/lib/transactions/ready-matches'
import {
  decisionCount,
  foldKeyOf,
  fromSource,
  inboxKeyAction,
  openableKeys,
  placeCounts,
  placeRows,
  removableItemId,
  rowKeyOfItem,
  rowsByKey,
  shownPlace,
  sourcesOf,
  withoutItems,
  type DecisionStage,
  type SourceKey,
} from '@/lib/worklist/decision-inbox'
import {
  DECISION_INBOX_FOLD_PARAM,
  DECISION_INBOX_NEXT_PARAM,
  DECISION_INBOX_ITEM_PARAM,
  DECISION_INBOX_PATH,
  DECISION_INBOX_PLACE_PARAM,
  DECISION_INBOX_ROW_PARAM,
  DECISION_INBOX_SOURCE_PARAM,
  decisionInboxHref,
  parseFoldKey,
  parseItemId,
  parsePlace,
  parseRowKey,
  parseSource,
  proposalReviewHref,
  proposalRowKey,
} from '@/lib/worklist/decision-inbox-address'
import { exactTransactionIds, foldPreviousSystem, ownSort, type NextStepPlace, type NextStepRow, type RowFold } from '@/lib/worklist/next-step-list'
import type { RowOpenedVia } from '@/lib/worklist/inkorg-events'
import type { PendingOperation } from '@/types'
import { pickHemStep, type HemNextStepFacts } from '@/lib/worklist/hem-step'
import { persistUiState } from '@/lib/ui-state/client'
import { DecisionList, rowElementId } from './DecisionList'
import { HittaMailLine } from './HittaMailLine'
import { InkorgMovedLine } from './InkorgMovedLine'
import { InkorgStepLine, InkorgWeeklyLine } from './InkorgNextStep'
import { StartStepOrList, booksStartStepKey, readBooksStartStep } from './StartStep'
import { trackInkorg } from './track'
import { useInkorgTracking } from './use-inkorg-tracking'
import type { RowFaceSources } from './row-face'
import { searchPlace } from './row-search'
import { pressedSort, sortPlace } from './row-sort'
import type { AttestableInvoice } from '@/components/supplier-invoices/attest/AttestSeveralBar'
import type { StageContext } from './stage-context'
import { useRowActions } from './use-row-actions'

// The focus view and what it opens load once a row is opened: the list is the first view.
const DecisionFocus = dynamic(() => import('./DecisionFocus'), { ssr: false })
const ReadyMatchesDialog = dynamic(() => import('@/components/bookkeeping/ReadyMatchesDialog').then((mod) => mod.ReadyMatchesDialog))
// Godkänn's bulk approval shows its bar, its approve-all panel and its spot check only once asked
// for (a box ticked, the approve-all pressed): they load then, with the review parts they show.
const BulkApproveBar = dynamic(() => import('@/components/pending-operations/bulk/BulkApproveBar').then((mod) => mod.BulkApproveBar))
const BulkApproveAllPanel = dynamic(() =>
  import('@/components/pending-operations/bulk/BulkApproveAllPanel').then((mod) => mod.BulkApproveAllPanel),
)
const GodkannSpotCheck = dynamic(() => import('./GodkannSpotCheck').then((mod) => mod.GodkannSpotCheck))

const AttestSeveralBar = dynamic(() => import('@/components/supplier-invoices/attest/AttestSeveralBar').then((mod) => mod.AttestSeveralBar))

const NO_PROPOSALS: readonly PendingOperation[] = []
const NO_ATTESTABLE: readonly AttestableInvoice[] = []

/** Back to the top of the content: the panel scrolls on desktop, the window on a phone. */
function scrollContentTop() {
  document.getElementById('main-content')?.scrollTo({ top: 0 })
  window.scrollTo({ top: 0 })
}

/** The row whose button has the focus, by its key. */
function focusedRowKey(): string | null {
  const active = document.activeElement
  return active instanceof HTMLElement ? (active.dataset.inboxRow ?? null) : null
}

/** The row's button takes the focus, scrolled into view. */
function focusRow(key: string) {
  const button = document.getElementById(rowElementId(key))
  button?.focus({ preventScroll: true })
  button?.scrollIntoView({ block: 'nearest' })
}

interface DecisionInboxProps {
  /** Inkommande is the new page for the company: a document opens here as it opens there. */
  documentsOnDesk: boolean
  /** The question list is switched on: its open questions are rows under Svara. */
  questionsEnabled: boolean
  startable?: InkorgStartable
  ownerAccount?: string | null
  paymentAccounts?: readonly InkorgPaymentAccount[]
  /** What Hem's next step is picked from (lib/worklist/next-step-facts.ts); null where it is not switched on. */
  nextStep?: HemNextStepFacts | null
  /** Any agent is connected for the person, also one no chat can be opened in. */
  agentConnected?: boolean
  /** The line about the pages the Inkorg took in is due (lib/worklist/inkorg-moved.ts). */
  movedHereLine?: boolean
  /** This person closed the first-visit card about the sources (ui_state.kallor_intro_closed); it shows only where the page says it is not. */
  kallorIntroClosed?: boolean
  /** This person put off Hitta's line about the mail for this company (ui_state.hitta_mail_hint_closed). */
  hittaMailHintClosed?: boolean
}

/**
 * Inkorg, the decision inbox (lib/worklist/decision-inbox.ts): every
 * decision that waits for the person, from every source, one row per affär
 * under the verb of its next step, worked down like a mail inbox. Opening a
 * row puts it in focus in place of the list, as Inkommande opens an item
 * (InkorgFocus on the desk, FocusDesk): the thing itself on the left, the
 * decision on the right, made through the doors its own page uses. A row that
 * is decided leaves the list and the next one opens; back (or Esc) returns to
 * the list at the row. In the list J and K (or the arrows) move between rows
 * and Enter opens one; in focus J and K step, Esc goes back.
 *
 * The open row is in the address (?rad=), so a link to one proposal opens it
 * here (/pending/[id] leads here); a proposal or question the list no longer
 * holds opens on its own page instead.
 */
export function DecisionInbox(props: DecisionInboxProps) {
  // useSearchParams needs a Suspense boundary on a server-rendered page.
  return (
    <Suspense fallback={null}>
      <DecisionInboxInner {...props} />
    </Suspense>
  )
}

function DecisionInboxInner({
  documentsOnDesk,
  questionsEnabled,
  startable,
  ownerAccount = null,
  paymentAccounts,
  nextStep = null,
  agentConnected = false,
  movedHereLine = false,
  kallorIntroClosed = true,
  hittaMailHintClosed = true,
}: DecisionInboxProps) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const tPending = useTranslations('pending')
  const router = useRouter()
  const searchParams = useSearchParams()
  const { canWrite } = useCanWrite()
  const companyId = useCompanyOptional()?.company?.id ?? null
  const read = useNextStepRows({ questionsEnabled })
  // The start step's read starts with the list's (the step itself reads it from the same cache).
  useSWR(booksStartStepKey(companyId, canWrite), readBooksStartStep)
  const { toBook, proposalCount, loading, failed, retry } = read
  const items = useMemo(() => new Map(toBook.inboxItems.map((item) => [item.id, item])), [toBook.inboxItems])
  // What the rows show before they open: read from what the list already read, nothing more.
  const faceSources = useMemo<RowFaceSources>(
    () => ({ items, questions: read.questions, proposals: read.proposals, attestFacts: read.attestFacts, today: todayIsoStockholm() }),
    [items, read.questions, read.proposals, read.attestFacts],
  )

  // What a decision touches is read again, by the kind of row decided; the menu's counts follow.
  const refreshFor = async (kind: DecisionStage['kind']) => {
    const reads: Record<DecisionStage['kind'], Array<() => Promise<unknown>>> = {
      document: [toBook.refreshDocuments, toBook.refreshBankRows, read.refreshSupplierInvoices, read.refreshAttests, read.refreshProposals],
      missing: [toBook.refreshBankRows, toBook.refreshDocuments, read.refreshPurchases],
      bank: [toBook.refreshBankRows, toBook.refreshDocuments, read.refreshPurchases],
      skattekonto: [toBook.refreshSkattekonto],
      supplier_invoice: [read.refreshSupplierInvoices, toBook.refreshBankRows],
      attest: [read.refreshAttests, read.refreshSupplierInvoices],
      question: [read.refreshQuestions, read.refreshProposals],
      proposal: [read.refreshProposals, toBook.refreshBankRows, toBook.refreshDocuments, toBook.refreshSkattekonto, read.refreshSupplierInvoices, read.refreshAttests],
      task: [toBook.refreshDocuments],
    }
    await Promise.all(reads[kind].map((readAgain) => readAgain()))
    refreshWorklistBadges()
  }
  // The stages hold on to `handled` across renders (a timer, a dialog): one function that calls the newest reads.
  const refreshRef = useRef(refreshFor)
  useEffect(() => {
    refreshRef.current = refreshFor
  })
  const handled = useCallback((kind: DecisionStage['kind']) => refreshRef.current(kind), [])

  const [openKey, setOpenKey] = useState<string | null>(() => parseRowKey(searchParams.get(DECISION_INBOX_ROW_PARAM)))
  // How the next row opens, for its event (use-inkorg-tracking.ts): set just before the open row changes.
  // A row the address names opens without a press.
  const openVia = useRef<RowOpenedVia>('address')
  // What the address asked for when the page opened, for the list's event.
  const [entered] = useState<'row' | 'place' | 'list'>(() =>
    searchParams.get(DECISION_INBOX_ROW_PARAM) || searchParams.get(DECISION_INBOX_ITEM_PARAM)
      ? 'row'
      : searchParams.get(DECISION_INBOX_PLACE_PARAM)
        ? 'place'
        : 'list',
  )
  const [motion, setMotion] = useState<FocusMotion>({ direction: 0, completed: false })
  // The tab the person chose (or the address named); shownPlace falls back to the first that holds rows.
  const [wantedPlace, setWantedPlace] = useState<NextStepPlace | null>(() => parsePlace(searchParams.get(DECISION_INBOX_PLACE_PARAM)))
  // The way in the person chose to list (Inkommande's door views): none lists every row.
  const [wantedSource, setWantedSource] = useState<SourceKey | null>(() => parseSource(searchParams.get(DECISION_INBOX_SOURCE_PARAM)))
  // The search over the shown group, kept from group to group as Att bokföra keeps it between its
  // tabs: a purchase that gets its receipt moves from Hitta to Bokför. The address follows it.
  const [search, setSearch] = useState(() => readListSearch(searchParams))
  // The sort a head was pressed into, kept the same way; null lists each group in its own order.
  const [sort, setSort] = useState(() => readListSort(searchParams, TX_SORT_COLUMNS))
  useListViewAddress(DECISION_INBOX_PATH, { [LIST_SEARCH_KEY]: search, ...listSortKeys(sort) })
  // What the field says now, for a press made while the list still follows it.
  const typedSearch = useRef(search)
  // Every row of the group is drawn: as a transition, a long list never holds up the next key.
  const searchFor = (text: string) => {
    typedSearch.current = text
    startTransition(() => setSearch(text))
  }
  // Whether the list has caught up with the field: a press that acts on several rows waits for it.
  const listed = () => typedSearch.current === search
  // The open row the search found when it opened: it keeps its place while it is open, also when
  // what it says changes under it (a document that has now been read).
  const [heldKey, setHeldKey] = useState<string | null>(null)
  // A filing approved here that is filed only once it is signed: the dialog outlives its row.
  const [signingPrompt, setSigningPrompt] = useState<SigningPrompt | null>(null)
  // Godkänn's spot check before approving all (SpotCheckSample), in place of its list while open.
  const [spotCheck, setSpotCheck] = useState(false)
  // Approvals that did not go through, of a bulk run or from the proposal's own stage, per proposal: said under its row.
  const [approvalResults, setApprovalResults] = useState<ApprovalResults>(NO_APPROVAL_RESULTS)
  const setApprovalFailure = useCallback((id: string, failure: ApprovalFailure | null) => {
    setApprovalResults((previous) => (failure ? recordFailure(previous, id, failure) : clearFailure(previous, id)))
  }, [])
  // The ones given from a stage that have no answer yet, so a proposal opened again meanwhile is not approved twice.
  const [approving, setApprovingIds] = useState<ReadonlySet<string>>(new Set())
  const setApproving = useCallback((id: string, on: boolean) => {
    setApprovingIds((previous) => new Set(on ? [...previous, id] : [...previous].filter((other) => other !== id)))
  }, [])
  // The folds shown unfolded (a feed's rows, a portal's purchases); the address may name one (an Inkommande portal link).
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => {
    const asked = parseFoldKey(searchParams.get(DECISION_INBOX_FOLD_PARAM))
    return new Set(asked ? [asked] : [])
  })
  const toggleFold = useCallback((key: string) => {
    setUnfolded((previous) => {
      const next = new Set(previous)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }, [])

  // An opened document's answers: Inkommande's own (one click held for Ångra, the voucher guard, Jag betalar i banken).
  const listRef = useRef(read.list)
  useEffect(() => {
    listRef.current = read.list
  }, [read.list])
  // Where the person is, for the answers that arrive later (a refused one-click booking).
  const openKeyRef = useRef(openKey)
  useEffect(() => {
    openKeyRef.current = openKey
  }, [openKey])
  // An item back in focus: always when the person asked (Ångra, Öppna); a booking that came back
  // refused only while they are on the list or still on that row, never pulling them off another
  // row's open dialog or note: the focus actions then say it in a toast with Öppna.
  const bringBack = useCallback((itemId: string, asked: boolean): boolean => {
    const key = rowKeyOfItem(listRef.current, itemId)
    if (!key) return false
    const current = openKeyRef.current
    if (!asked && current !== null && current !== key) return false
    setMotion({ direction: -1, completed: false })
    openVia.current = 'back'
    setOpenKey(key)
    if (asked) scrollContentTop()
    return true
  }, [])
  const refreshDocuments = useCallback(() => refreshRef.current('document'), [])
  const onRemovalUndone = useCallback(
    async (ids: string[]) => {
      await refreshRef.current('document')
      if (ids.length === 1) bringBack(ids[0], true)
    },
    [bringBack],
  )
  const focusActions = useFocusActions({ refresh: refreshDocuments, bringBack, onRemovalUndone })
  const hiddenItems = useMemo(() => new Set([...focusActions.booking, ...focusActions.following]), [focusActions.booking, focusActions.following])
  // The bank rows the previous system already booked (the notice's read below): one row of their own under Bokför.
  const [previousRows, setPreviousRows] = useState<{ cutoff: string; transactionIds: string[] } | null>(null)
  const openPreviousConfirm = useRef<(() => void) | null>(null)
  const list = useMemo(() => foldPreviousSystem(withoutItems(read.list, hiddenItems), previousRows), [read.list, hiddenItems, previousRows])

  // A row's way off the list reads the list again as a decision does, with the menu's counts.
  const rowActions = useRowActions({ refreshBankRows: () => handled('bank'), refreshDocuments: () => handled('task') })
  // The connected mailbox's provider, read off the items, so a mailbox wears its name (Gmail).
  const mailProvider = useMemo(() => mailProviderOf(toBook.inboxItems), [toBook.inboxItems])

  const byKey = useMemo(() => rowsByKey(list), [list])
  const openRow = openKey ? (byKey.get(openKey) ?? null) : null
  // The ways in the rows came through, and the list as one of them shows it: a way in with no
  // row left lists every row again.
  const doorOfItem = useCallback((id: string) => {
    const item = items.get(id)
    // Each connected mailbox on its own, so a company with several sees which one a row came out of.
    return item ? sourceKeyOf(item) : null
  }, [items])
  const sources = useMemo(() => sourcesOf(list, doorOfItem), [list, doorOfItem])
  const source = wantedSource !== null && sources.some((entry) => entry.source === wantedSource) ? wantedSource : null
  const shownList = useMemo(() => fromSource(list, source, doorOfItem), [list, source, doorOfItem])
  const openListed = openRow === null || rowsByKey(shownList).has(openRow.key)
  // An open row shows its own place: the keys step through its group, and back lands on its tab.
  const shown = shownPlace(shownList, openRow?.place ?? wantedPlace)
  // The shown group as the search and the sort leave it: what is listed, stepped through and picked. The counts stay the whole group's.
  const held = openKey === heldKey ? heldKey : null
  const found = useMemo(
    () => sortPlace(searchPlace(shownList, shown, search, faceSources, held), shown, sort, faceSources),
    [shownList, shown, search, faceSources, held, sort],
  )
  const openFound = openRow === null || rowsByKey(found).has(openRow.key)
  const keys = useMemo(() => openableKeys(placeRows(found, shown), unfolded), [found, shown, unfolded])
  // A row opened out of a fold keeps its fold unfolded, so the keys step through its neighbours and back lands beside it.
  const openFold = openKey ? foldKeyOf(list, openKey) : null
  useEffect(() => {
    if (openFold && !unfolded.has(openFold)) setUnfolded((previous) => new Set([...previous, openFold]))
  }, [openFold, unfolded])
  useEffect(() => {
    if (openRow && openRow.place !== wantedPlace) setWantedPlace(openRow.place)
    // A row opened from an address that the chosen way in does not list: every row is listed again.
    if (!openListed) setWantedSource(null)
    // The same for a row the search does not find, asked once the way in lists it.
    else if (!openFound) {
      typedSearch.current = ''
      setSearch('')
    }
    setHeldKey(openRow && openFound ? openRow.key : null)
  }, [openRow, wantedPlace, openListed, openFound])
  const empty = list.groups.length === 0 && list.onTheWay.length === 0
  useInkorgTracking({ list, byKey, openKey, shown, loading, failed, proposalCount, entered, viaRef: openVia })
  // The next step Hem names, picked by its rule from what this list holds: the bank rows under
  // Bokför are what the person's AI would prepare (a fold's rows are booked together, never by
  // it), and a proposal that already would book a row has taken that row in under Godkänn.
  const bookableBankRows = useMemo(
    () => placeRows(list, 'bokfor').filter((row) => row.subject.kind === 'to_book' && row.subject.row.kind === 'bank').length,
    [list],
  )
  const nextStepRule = useMemo(
    () =>
      nextStep && !loading && !failed
        ? pickHemStep({
            // The list is its own urgency: what cannot wait is in its group, red.
            urgent: 0,
            proposals: proposalCount,
            bankRows: bookableBankRows,
            preparedRows: 0,
            client: nextStep.client,
            agentConnected,
            preparation: nextStep.preparation,
            weeklyAnsweredAt: nextStep.weeklyAnsweredAt,
            now: new Date(nextStep.now),
            canWrite,
            incomplete: false,
            setupOpen: false,
            notStarted: false,
          })
        : null,
    [nextStep, loading, failed, proposalCount, bookableBankRows, agentConnected, canWrite],
  )
  // Offered where its rows are: preparing (or connecting an AI) over Bokför's list, the weekly run
  // under an empty Inkorg. Approving is Godkänn's own group, first in the list.
  const stepOnBokfor = nextStepRule && (nextStepRule.kind === 'prepare' || nextStepRule.kind === 'connect_ai') && shown === 'bokfor' && !openRow ? nextStepRule : null
  const stepWhenEmpty = nextStepRule?.kind === 'weekly' && empty && !openRow ? nextStepRule : null
  const shownStep = stepOnBokfor ?? stepWhenEmpty
  // Once per page load and kind, when it is on the screen.
  const stepTracked = useRef(new Set<string>())
  useEffect(() => {
    if (!shownStep || stepTracked.current.has(shownStep.kind)) return
    stepTracked.current.add(shownStep.kind)
    trackInkorg('inkorg_step_shown', {
      kind: shownStep.kind,
      rows: shownStep.kind === 'weekly' ? null : shownStep.rows,
      weekly: shownStep.kind === 'prepare' ? shownStep.weekly : null,
      client: shownStep.kind === 'connect_ai' ? null : shownStep.client,
    })
  }, [shownStep])
  // The AI works in another tab: once work was handed to it, each return here reads the list and
  // the page's facts again, so what it prepared is what the person meets (under Godkänn).
  const [handedOff, setHandedOff] = useState(false)
  useEffect(() => {
    if (!handedOff) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      void handled('proposal')
      router.refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [handedOff, handled, router])
  const handOff = useCallback(() => setHandedOff(true), [])
  // The line about the pages the Inkorg took in, until it is closed: a lost save only shows it again.
  const [movedOpen, setMovedOpen] = useState(movedHereLine)
  const closeMoved = () => {
    setMovedOpen(false)
    persistUiState({ inkorg_moved_seen: new Date().toISOString() })
  }

  // A fold's press: unfolded or folded, with its event.
  const pressFold = (key: string) => {
    const row = byKey.get(key)
    if (row?.subject.kind === 'fold') {
      trackInkorg('inkorg_fold_pressed', { fold: row.subject.fold.kind, action: unfolded.has(key) ? 'fold' : 'unfold', members: row.subject.fold.members.length })
    }
    toggleFold(key)
  }
  // A fold's one way through all its rows.
  const pressFoldAction = (fold: RowFold, action: 'book_together' | 'open_portal' | 'mark_previous') =>
    trackInkorg('inkorg_fold_pressed', { fold: fold.kind, action, members: fold.members.length })
  // Another group shown: from the list (its picker, or its Nästa), or from the menu.
  const showPlace = (place: NextStepPlace, from: 'list' | 'menu') => {
    trackInkorg('inkorg_place_shown', { place, from, was: shown })
    setWantedPlace(place)
    setSpotCheck(false)
  }

  // Removing several at once, as Inkommande's list does: the shown rows whose document the
  // opened row would let a person remove. A row that leaves the tab leaves the selection.
  const removable = useMemo(() => {
    if (!canWrite || loading || failed) return []
    return placeRows(found, shown).flatMap((row) => {
      const id = removableItemId(row)
      const item = id ? items.get(id) : undefined
      return item && offersRemoval(item) ? [item] : []
    })
  }, [canWrite, loading, failed, found, shown, items])
  const removableIds = useMemo(() => removable.map((item) => item.id), [removable])
  const removableSet = useMemo(() => new Set(removableIds), [removableIds])
  // The removals that can be undone: what the bar's confirm and its Ångra may promise.
  const putBackIds = useMemo(() => new Set(removable.filter(removalCanBePutBack).map((item) => item.id)), [removable])
  const selection = useBulkSelection(removableIds)
  // The menu's Inkorg row says what this list says (decisionCount), as the list stands.
  usePublishInboxCount(companyId, loading || failed ? null : decisionCount(list, proposalCount))
  // The menu's rows under Inkorg: each group with its count as the page lists them, and the one shown.
  usePublishInboxPlaces(companyId, loading || failed ? null : { places: placeCounts(shownList, proposalCount), shown })

  // The address names the open row, so a reload or a shared link opens it; no navigation, no server render.
  useEffect(() => {
    const url = new URL(window.location.href)
    if (openKey) url.searchParams.set(DECISION_INBOX_ROW_PARAM, openKey)
    else url.searchParams.delete(DECISION_INBOX_ROW_PARAM)
    if (wantedPlace) url.searchParams.set(DECISION_INBOX_PLACE_PARAM, wantedPlace)
    else url.searchParams.delete(DECISION_INBOX_PLACE_PARAM)
    if (wantedSource) url.searchParams.set(DECISION_INBOX_SOURCE_PARAM, wantedSource)
    else url.searchParams.delete(DECISION_INBOX_SOURCE_PARAM)
    url.searchParams.delete(DECISION_INBOX_NEXT_PARAM)
    url.searchParams.delete(DECISION_INBOX_ITEM_PARAM)
    url.searchParams.delete(DECISION_INBOX_FOLD_PARAM)
    if (url.href !== window.location.href) window.history.replaceState(null, '', url)
  }, [openKey, wantedPlace, wantedSource])

  // A decided row leaves the list: the next one opens by itself (the one after it, else the
  // one before), arriving as a finished one leaves; with none left, back to the list.
  // Before the effect that settles: a row that is gone when the list has loaded was not decided
  // here, and only what the address asks for opens.
  const settled = useRef(false)
  const previousKeys = useRef<string[]>(keys)
  useEffect(() => {
    const previous = previousKeys.current
    previousKeys.current = keys
    if (!settled.current || !openKey || byKey.has(openKey) || previous.length === 0) return
    setMotion({ direction: 1, completed: true })
    openVia.current = 'next'
    setOpenKey(focusAfterChange(previous, keys, openKey))
    // Only the list drives this; the open row it reads is the one the list changed under.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys])

  // Once the list has loaded, the row the address asked for. Where it waits no more: the row
  // after it when the address names one (back from the booking screen, booked: the next one
  // opens, as Inkommande steps on), the proposal's or the question's own page, else the list.
  const askedNext = useRef(parseRowKey(searchParams.get(DECISION_INBOX_NEXT_PARAM)))
  // An inbox item the address named (an Inkommande link, ?dokument=): the row it stands in opens.
  const askedItem = useRef(parseItemId(searchParams.get(DECISION_INBOX_ITEM_PARAM)))
  useEffect(() => {
    if (loading || failed || settled.current) return
    settled.current = true
    const asked = openKey
    if (!asked) {
      const key = askedItem.current ? rowKeyOfItem(list, askedItem.current) : null
      if (key) {
        openVia.current = 'address'
        setOpenKey(key)
      }
      return
    }
    if (byKey.has(asked)) return
    if (asked.startsWith('op:')) {
      router.replace(proposalReviewHref(asked.slice(3)))
      return
    }
    const next = askedNext.current ? byKey.get(askedNext.current) : undefined
    // Only one the search still finds opens by itself: any other would let go of the search.
    if (next && rowsByKey(searchPlace(list, next.place, search, faceSources)).has(next.key)) {
      setMotion({ direction: 1, completed: true })
      openVia.current = 'next'
      setOpenKey(next.key)
      return
    }
    // Its group is listed instead, with the search kept.
    if (next) setWantedPlace(next.place)
    if (asked.startsWith('q:') && questionsEnabled) {
      router.replace('/questions')
      return
    }
    setOpenKey(null)
  }, [loading, failed, openKey, byKey, list, search, faceSources, router, questionsEnabled])

  const open = useCallback((key: string) => {
    setMotion({ direction: 0, completed: false })
    openVia.current = 'list'
    setOpenKey(key)
    scrollContentTop()
  }, [])
  // Back to the list, at the row it was opened from.
  const back = useCallback(() => {
    const was = openKey
    setOpenKey(null)
    if (was) window.requestAnimationFrame(() => focusRow(was))
  }, [openKey])
  const step = useCallback(
    (direction: 1 | -1) => {
      if (!openKey) return
      const to = neighbour(keys, openKey, direction)
      if (!to) return
      setMotion({ direction, completed: false })
      openVia.current = 'step'
      setOpenKey(to)
      scrollContentTop()
    },
    [keys, openKey],
  )

  // Approving several proposals at once under Godkänn, as Att godkänna does (use-bulk-approval.tsx):
  // the proposals the group lists, in its order; the reads of a decided proposal follow the run.
  const godkannOps = useMemo(() => {
    if (!canWrite || shown !== 'godkann') return NO_PROPOSALS
    return placeRows(found, 'godkann').flatMap((row) => {
      const op = row.subject.kind === 'proposal' ? read.proposals.get(row.subject.operationId) : undefined
      return op ? [op] : []
    })
  }, [canWrite, shown, found, read.proposals])
  const readProposals = useMemo(() => [...read.proposals.values()], [read.proposals])
  const bulk = useBulkApproval({
    ops: godkannOps,
    allOps: readProposals,
    active: shown === 'godkann',
    spotCheck,
    setSpotCheck,
    onSettled: () => void handled('proposal'),
    onUndone: (failures) => setApprovalResults((previous) => recordFailures(previous, failures)),
    // The first proposal the run left out on purpose opens here, to be decided on its own.
    reviewOne: (id) => open(proposalRowKey(id)),
    listed,
  })
  const proposalFailures = useMemo(
    () => new Map(Object.entries(approvalResults).map(([id, failure]) => [id, failureSentence(failure, tPending)])),
    [approvalResults, tPending],
  )

  // Attesting several at once: every invoice the group lists that nothing speaks against. A
  // payment that seems made or no account is read on the opened row, never in a bundle.
  const attestable = useMemo(
    () =>
      shown !== 'attestera'
        ? NO_ATTESTABLE
        : placeRows(found, shown).flatMap((row) => {
            if (row.subject.kind !== 'attest') return []
            const facts = read.attestFacts.get(row.subject.supplierInvoiceId)
            const invoice = read.attests.get(row.subject.supplierInvoiceId)
            return invoice && facts && facts.accounts.length > 0 && !facts.looks_paid ? [{ invoice, book: canWrite && facts.books_on !== null }] : []
          }),
    [shown, found, read.attestFacts, read.attests, canWrite],
  )
  const attestSelection = useBulkSelection(attestable.map((entry) => entry.invoice.supplier_invoice_id))
  const [attestFailures, setAttestFailures] = useState<ReadonlyMap<string, string>>(new Map())

  // The keys. In focus, Inkommande's own (J or the right arrow on, K or the left arrow back,
  // Esc to the list); in the list, J and K (or the arrows) move between the rows, whose
  // buttons Enter opens.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const input = {
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        targetIsEditable: isEditableTarget(event.target),
        overlayOpen: isOverlayBlocking(document),
      }
      if (openKey) {
        const action = focusKeyAction(input)
        if (!action) return
        event.preventDefault()
        if (action === 'back') back()
        else step(action === 'next' ? 1 : -1)
        return
      }
      const action = inboxKeyAction(input)
      if (action !== 'next' && action !== 'previous') return
      const from = focusedRowKey()
      const to = from ? neighbour(keys, from, action === 'next' ? 1 : -1) : (keys[0] ?? null)
      if (!to) return
      event.preventDefault()
      focusRow(to)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [back, keys, openKey, step])

  // The menu's Inkorg row while the page is showing: the list, as arriving shows it.
  // A group's row under it (?grupp=) shows that group.
  useNavClickTo(DECISION_INBOX_PATH, (href) => {
    const place = parsePlace(new URL(href, window.location.origin).searchParams.get(DECISION_INBOX_PLACE_PARAM))
    if (place) showPlace(place, 'menu')
    setOpenKey(null)
    setSpotCheck(false)
    scrollContentTop()
  })

  // The exact matches under Koppla: one press opens the ready-made matches' review with them.
  // While a search is on, only the ones it found.
  const searching = search.trim() !== ''
  const exact = useMemo(() => exactTransactionIds(searching ? found : list), [searching, found, list])
  const [reviewing, setReviewing] = useState<readonly ReadyMatch[] | null>(null)
  const pressExact = () => {
    // The review takes what the field says, also while the list still follows it.
    const typed = typedSearch.current
    const pressed = typed === search ? exact : exactTransactionIds(typed.trim() === '' ? list : searchPlace(shownList, shown, typed, faceSources))
    if (pressed.length === 0) return
    trackInkorg('inkorg_exact_pressed', { count: pressed.length })
    const chosen = new Set(pressed)
    setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))
  }

  // Bank rows from before the imported books end: the confirm Att bokföra and Bankrader show,
  // offered here by the list's own row for them (Förra bokföringen), so it competes with no line.
  const bankRowCount = useMemo(() => toBook.rows.filter((r) => r.kind === 'bank').length, [toBook.rows])
  const previousSystemNotice = usePreviousSystemRowsNotice({
    openRowCount: bankRowCount,
    onMarked: () => void toBook.refreshBankRows(),
    onShowIgnored: () => router.push(IGNORED_ROWS_HREF),
    // The rows are one row of the list (Förra bokföringen), which offers the confirm: no line of its own.
    onRows: setPreviousRows,
    openConfirmRef: openPreviousConfirm,
    lineHidden: true,
  })

  const contextOf = (row: NextStepRow): StageContext => ({
    row,
    read,
    items,
    documentsOnDesk,
    startable,
    ownerAccount,
    paymentAccounts,
    canWrite,
    rowActions,
    focusActions,
    // Back from a page opened here (the booking screen): this row, or once it has left, the one after it.
    backHref: decisionInboxHref(row.key, neighbour(keys, row.key, 1) ?? neighbour(keys, row.key, -1), search, sort),
    handled,
    close: back,
    skip: () => (neighbour(keys, row.key, 1) ? step(1) : back()),
    promptSigning: setSigningPrompt,
    approvalResults,
    setApprovalFailure,
    approving,
    setApproving,
  })

  const help = <HelpPopover>{t('help')}</HelpPopover>
  // The page's news over the list: rows from before the imported books, and mailed files that
  // were not saved, and why. Under the heading, whichever heads the page.
  const notices = (
    <>
      {/* Over work, the first-visit card is one line; over an empty Inkorg it is the page. */}
      <KallorFirstRun closed={kallorIntroClosed} compact={!empty} />
      {/* Hitta's own ask for the mail waits until the card, which asks for it first, is closed. */}
      {shown === 'hitta' && kallorIntroClosed && <HittaMailLine closed={hittaMailHintClosed} />}
      {movedOpen && <InkorgMovedLine questions={questionsEnabled} onClose={closeMoved} />}
      {previousSystemNotice}
      <UnsavedArrivalsLine
        onOpenItem={(id) => {
          const key = rowKeyOfItem(list, id)
          if (key) open(key)
        }}
        canOpenItem={(id) => rowKeyOfItem(list, id) !== null}
      />
    </>
  )

  return (
    <div className="space-y-4">
      {/* One inbox: what came in is here while it waits, and in Hanterat once it is handled. */}
      {/* The list heads itself with its group (DecisionList); everywhere else the page is Inkorg. */}
      {(loading || failed || empty || !shown || openRow) && <PageHeader title={t('title')} help={help} />}

      {!loading && !failed && !openRow && (empty || !shown) && notices}

      {failed ? (
        <LoadError title={tGroups('load_error')} onRetry={() => void retry()} />
      ) : loading ? (
        <TableSkeleton rows={6} />
      ) : openRow && openKey ? (
        <DecisionFocus
          keys={keys}
          openKey={openKey}
          motion={motion}
          rowOf={(key) => byKey.get(key) ?? null}
          contextOf={contextOf}
          onStep={step}
          onBack={back}
        />
      ) : empty || !shown ? (
        <EmptyState tone="done" title={tGroups('empty_title')} description={tGroups('empty_description')}>
          {stepWhenEmpty && <InkorgWeeklyLine step={stepWhenEmpty} onHandedOff={handOff} />}
        </EmptyState>
      ) : bulk.spotCheckOpen ? (
        <GodkannSpotCheck bulk={bulk} canWrite={canWrite} onOpen={open} onBack={() => setSpotCheck(false)} />
      ) : (
        <StartStepOrList help={help} onRowsSetAside={() => void handled('bank')} onShowIgnored={() => router.push(IGNORED_ROWS_HREF)}>
        <DecisionList
          list={shownList}
          rows={placeRows(found, shown)}
          shown={shown}
          onShow={(place) => {
            showPlace(place, 'list')
            scrollContentTop()
          }}
          faceSources={faceSources}
          onOpen={open}
          search={search}
          onSearch={searchFor}
          sort={sort ?? ownSort(shown)}
          onSort={(column) => setSort(pressedSort(sort, column, shown))}
          proposalCount={proposalCount}
          proposalsRead={PROPOSALS_READ}
          notices={notices}
          exactCount={canWrite ? exact.length : 0}
          onPressExact={pressExact}
          sources={sources}
          source={source}
          onSource={(next) => {
            setWantedSource(next)
            scrollContentTop()
          }}
          mailProvider={mailProvider}
          selection={canWrite ? selection : undefined}
          selectable={removableSet}
          unfolded={unfolded}
          stepLine={stepOnBokfor ? <InkorgStepLine step={stepOnBokfor} onHandedOff={handOff} /> : null}
          stepLeads={stepOnBokfor?.kind === 'prepare'}
          onToggleFold={pressFold}
          onFoldAction={pressFoldAction}
          // Its confirm marks every one of them: not offered beside the ones a search found.
          onMarkPreviousSystem={searching ? undefined : () => listed() && openPreviousConfirm.current?.()}
          approvals={canWrite ? { bulk, failures: proposalFailures } : undefined}
          attests={{ selection: attestSelection, selectable: new Set(attestable.map((entry) => entry.invoice.supplier_invoice_id)), failures: attestFailures }}
        />
        <RemoveSeveralBar selection={selection} selectableCount={removableIds.length} putBackIds={putBackIds} listed={listed} onRemoved={() => handled('document')} />
        {attestSelection.selectedIds.size > 0 && (
          <AttestSeveralBar
            invoices={attestable}
            selection={attestSelection}
            listed={listed}
            onAnswered={(failures) => {
              setAttestFailures(failures)
              return handled('attest')
            }}
            onUndone={() => void handled('attest')}
          />
        )}
        {/* Godkänn's bulk bar: the proposals picked, approved or rejected together. */}
        {canWrite && bulk.selection.selectedIds.size > 0 && <BulkApproveBar bulk={bulk} canWrite={canWrite} rejecting={bulk.rejecting} />}
        {/* The way back for what was removed by mistake, for whoever may remove. */}
        {canWrite && <RemovedItemsLink className="mt-4" onRestored={() => handled('document')} />}
        </StartStepOrList>
      )}

      {reviewing && (
        <ReadyMatchesDialog
          matches={reviewing}
          onOpenChange={(isOpen) => {
            if (!isOpen) setReviewing(null)
          }}
          onMatched={() => void handled('bank')}
        />
      )}
      {/* What Godkänn's approve-all does, under it while it is armed. */}
      {bulk.armedFrom === 'top' && <BulkApproveAllPanel bulk={bulk} />}
      {rowActions.confirmDialog}
      {focusActions.dialogs}
      <SigningPromptDialog prompt={signingPrompt} onClose={() => setSigningPrompt(null)} />
    </div>
  )
}
