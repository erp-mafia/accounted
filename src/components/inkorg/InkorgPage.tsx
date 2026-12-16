'use client'

import dynamic from 'next/dynamic'
import { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowTopRightOnSquareIcon, ArrowUpTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { useToast } from '@/components/ui/use-toast'
import { HelpPopover } from '@/components/ui/help-popover'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { removalCanBePutBack } from '@/lib/documents/inbox-item-state'
import { cn } from '@/lib/utils'
import { INKORG_FOCUS_FIRST, INKORG_FOCUS_QUERY, INKORG_HREF, INKORG_VIEW_QUERY } from '@/lib/inkorg/flag'
import { TO_BOOK_PATH, TO_BOOK_RETURN_PARAM, toBookReturnPath } from '@/lib/bookkeeping/to-book'
import { useClaimNavRow } from '@/components/dashboard/nav-row-claim'
import { useNavClickTo } from '@/components/dashboard/nav-click'
import { ALL_STARTABLE, offersRemoval, type InkorgStartable } from '@/lib/inkorg/decision'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import { focusAfterChange, focusKeyAction, neighbour } from '@/lib/inkorg/focus'
import {
  companionOf,
  DEFAULT_VIEW,
  doorsInUse,
  focusViewFor,
  mailProviderOf,
  needCount,
  parseViewKey,
  queueFor,
  recentlyRoutedAway,
  viewKey,
  type InkorgItem,
  type InkorgView,
} from '@/lib/inkorg/items'
import {
  dragCarriesFiles,
  keepAttachedInPlace,
  missingDecision,
  noteAttached,
  noteReleased,
  orderMissing,
  splitMissing,
  type AttachedHere,
} from '@/lib/inkorg/missing'
import { pageDropUploads, splitPageDrop } from '@/lib/inkorg/page-drop'
import { portalRows, purchasesAtPortal } from '@/lib/inkorg/portals'
import { useDoorName } from './door-icon'
import { InkorgFocus, type FocusMotion } from './InkorgFocus'
import { InkorgList } from './InkorgList'
import { RemoveSeveralBar } from './RemoveSeveralBar'
import { RemovedItemsLink } from './RemovedItems'
import { useUndoRemoval } from './use-undo-removal'
import { InkorgToolbar } from './InkorgToolbar'
import { MissingFocusStage } from './MissingFocusStage'
import { MissingUnderlagList } from './MissingUnderlagList'
import { PortalLinkForm } from './PortalLinkForm'
import { addPortal, changePortal, removePortal } from './company-portals-client'
import { FocusStage, type FinePrintOpen } from './FocusStage'
import { FetchWithAiButton } from './FetchWithAiButton'
import { followCompanion } from './follow-companion'
import { WORK_AREA_CLASS } from './frame'
import { UploadButton, useInboxUpload } from './UploadButton'
import { UnsavedArrivalsLine } from './UnsavedArrivalsLine'
import { useAttachUnderlag } from './use-attach-underlag'
import { PayInBankDialog, type PayInBankTarget } from './PayInBankDialog'
import { useInkorgData } from './use-inkorg-data'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { useMissingContext } from './use-missing-context'
import { useExpectations } from './use-expectations'
import { ViewHeading } from './row-parts'
import { BOOK_URL, type OneClickBooking } from './use-booking-plan'
import { oneClickDoneWords } from './one-click-words'
import type { BankMatch } from '@/lib/documents/inbox-bank-match'
import type { InkorgBooked } from '@/lib/operations/inkorg-book'
import { ToastAction } from '@/components/ui/toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import { voucherWarningsOfRefusal } from '@/lib/bookkeeping/voucher-warnings-refusal'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'

/** The mailbox dialog, loaded when it is first opened: the page's first view does not render it. */
const AddMailboxDialog = dynamic(() => import('./AddMailboxDialog').then((mod) => mod.AddMailboxDialog), { ssr: false })

/** How long "Klart" stays on a finished item when it did not leave the queue after all. */
const DONE_MARK_MS = 600

/** How long a one-click booking waits in the browser for Ångra before it is sent. */
const BOOK_UNDO_MS = 5000

/**
 * A one-click booking refused for its date: the item comes back with its editor open (the date is
 * never moved), as it does when the books now say the editor is needed.
 */
const PERIOD_REFUSALS: ReadonlySet<string> = new Set(['PERIOD_LOCKED', 'TARGET_PERIOD_LOCKED', 'NO_OPEN_PERIOD_FOR_DATE', 'TARGET_PERIOD_CLOSED'])

/** A dialog, menu, listbox or alert is open over the page: its keys are its own. */
function overlayOpen(): boolean {
  return !!document.querySelector(
    '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]',
  )
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
}

/** Back to the top of the content: the panel scrolls on desktop, the window on a phone. */
function scrollContentTop() {
  document.getElementById('main-content')?.scrollTo({ top: 0 })
  window.scrollTo({ top: 0 })
}

const NO_PAYMENT_ACCOUNTS: readonly InkorgPaymentAccount[] = []

/**
 * Inkorg (the new page behind INKORG_V2_COMPANY_IDS): the top bar (title,
 * help, Ladda upp), then a rail of views, doors and portals as its own
 * column beside the selected view's list, and a focus view that works the
 * list through one item at a time. Everything it reads and every action it
 * takes goes through the invoice-inbox extension's HTTP API, the same calls
 * the Underlag workspace makes; core never imports the extension.
 *
 * On a desktop the rail runs the full height of the panel under the top
 * bar, with a hairline between it and the content, and stays put while the
 * content scrolls: the work area takes back MainContainer's padding so the
 * rail reaches the panel's edges. On a phone the rail is a strip of pills
 * above the list, as before.
 *
 * What the company can start and the owner's account come from the server
 * (lib/inkorg/startable.ts), read once per page load: the focus view never
 * offers an answer whose package is switched off. Without them every
 * package counts as on.
 */
export function InkorgPage({
  startable = ALL_STARTABLE,
  ownerAccount = null,
  paymentAccounts = NO_PAYMENT_ACCOUNTS,
}: {
  startable?: InkorgStartable
  /** The account a cost paid with the owner's own money is booked against (enskild firma: 2018). */
  ownerAccount?: string | null
  /** The company's cards and other accounts no bank feed brings rows in for (lib/inkorg/payment-accounts.ts). */
  paymentAccounts?: readonly InkorgPaymentAccount[]
} = {}) {
  // useSearchParams needs a Suspense boundary on a server-rendered page.
  return (
    <Suspense fallback={null}>
      <InkorgPageInner startable={startable} ownerAccount={ownerAccount} paymentAccounts={paymentAccounts} />
    </Suspense>
  )
}

function InkorgPageInner({
  startable,
  ownerAccount,
  paymentAccounts,
}: {
  startable: InkorgStartable
  ownerAccount: string | null
  paymentAccounts: readonly InkorgPaymentAccount[]
}) {
  const t = useTranslations('inkorg')
  const tToBook = useTranslations('to_book_list')
  const locale = useLocale()
  const searchParams = useSearchParams()
  const { toast } = useToast()
  const companyContext = useCompanyOptional()
  const companyId = companyContext?.company?.id ?? null
  // A viewer reads the portals but adds and changes none: useCanWrite's rule, which the
  // routes and RLS enforce. Outside a provider (the sandbox) the server still decides.
  const canWrite = !companyContext || (companyContext.role !== null && companyContext.role !== 'viewer')
  const { items, doorsUsed, mailProvider: listedMailProvider, itemsState, purchases, purchasesState, refresh } = useInkorgData(companyId)

  const [view, setView] = useState<InkorgView>(() => parseViewKey(searchParams.get(INKORG_VIEW_QUERY)))
  const [focusId, setFocusId] = useState<string | null>(null)
  const [motionState, setMotionState] = useState<FocusMotion>({ direction: 0, completed: false })
  const [revision, setRevision] = useState(0)
  const [finishingId, setFinishingId] = useState<string | null>(null)
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  // The dialog's code loads the first time it is opened, then stays mounted.
  const [addLoaded, setAddLoaded] = useState(false)
  const [finePrint, setFinePrint] = useState<FinePrintOpen>({ booking: false, fields: false })
  // "Jag betalar i banken": what to type in the bank, open over whatever comes next.
  const [payInBank, setPayInBank] = useState<PayInBankTarget | null>(null)
  // What the focus view read since about each item's bank row: newer than the list's own, so the row follows it.
  const [bankMatches, setBankMatches] = useState<ReadonlyMap<string, BankMatch | null>>(() => new Map())
  const onBankMatch = useCallback((itemId: string, match: BankMatch | null) => {
    setBankMatches((current) => {
      if (current.has(itemId) && current.get(itemId)?.transaction_id === match?.transaction_id) return current
      const next = new Map(current)
      next.set(itemId, match)
      return next
    })
  }, [])

  // Receipts on their way onto their invoice's booking: out of every queue meanwhile, so a
  // read that lands before they arrive never opens one as the next item.
  const [following, setFollowing] = useState<ReadonlySet<string>>(() => new Set())
  // One-click bookings held for Ångra, or on their way: out of every queue until they are booked or come back.
  const [booking, setBooking] = useState<ReadonlySet<string>>(() => new Set())
  // A one-click booking refused for its date: that item opens its editor, prefilled.
  const [editorRequest, setEditorRequest] = useState<{ itemId: string; nonce: number } | null>(null)
  // A one-click booking the voucher guard questions: its warnings, and the booking to send again if the person confirms.
  const [voucherConfirm, setVoucherConfirm] = useState<{ itemId: string; body: OneClickBooking; warnings: VoucherWarning[] } | null>(null)
  const [confirmingVoucher, setConfirmingVoucher] = useState(false)

  // Ladda upp and a file dropped on the page: one upload, so the two share a queue and a button label.
  const inboxUpload = useInboxUpload(refresh)
  // Where the page's drop outline is drawn while files are dragged over it; null at rest.
  const [dropRect, setDropRect] = useState<DOMRect | null>(null)
  const takesPageDrop = canWrite && pageDropUploads(view)
  const uploadDropped = useEffectEvent((dropped: File[]) => {
    if (dropped.length === 0) return
    // The button waits while files go up; a drop meanwhile is said, not lost in silence.
    if (inboxUpload.progress !== null) {
      toast({ title: t('page_drop_busy') })
      return
    }
    const { upload, refused } = splitPageDrop(dropped)
    void (async () => {
      const { sent, failed } = await inboxUpload.upload(upload)
      // The page shows one toast at a time: what was left out comes after the upload's own
      // toast, and names what did go in; a failed upload's message is the one that stays.
      if (refused.length === 0 || failed > 0) return
      toast({
        title: t('page_drop_refused', { count: refused.length }),
        description: sent > 0 ? t('page_drop_refused_body_rest', { count: sent }) : t('page_drop_refused_body'),
        ...(sent > 0 ? {} : { variant: 'destructive' as const }),
      })
    })()
  })
  // A file dropped anywhere on the panel goes up as Ladda upp sends it (Behöver dig and the
  // doors; Saknar underlag keeps its drop on the purchase, below). Native listeners on the
  // panel, as Arkiv's surface has (DocumentUploadZone): a dragenter/dragleave pair fires for
  // every child crossed, so a depth counter tells "left the panel" from "moved between rows",
  // and the panel reaches below a short list, where a missed drop would open the file in the tab.
  useEffect(() => {
    const surface = document.getElementById('main-content')
    if (!surface || !takesPageDrop) return
    let depth = 0
    // dragover repeats every few hundred ms at most while files are over the panel. A row
    // replaced mid-drag never sends its dragleave and leaves the count above zero, so the
    // outline also goes when the repeats stop.
    let idle: ReturnType<typeof setTimeout> | null = null
    const reset = () => {
      depth = 0
      if (idle) clearTimeout(idle)
      idle = null
      setDropRect(null)
    }
    const onDragEnter = (e: globalThis.DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer?.types)) return
      depth += 1
      if (depth === 1) setDropRect(surface.getBoundingClientRect())
    }
    const onDragOver = (e: globalThis.DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer?.types)) return
      // Without this the browser refuses the drop and opens the file instead.
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      if (depth === 0) {
        depth = 1
        setDropRect(surface.getBoundingClientRect())
      }
      if (idle) clearTimeout(idle)
      idle = setTimeout(reset, 1000)
    }
    const onDragLeave = (e: globalThis.DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer?.types)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDropRect(null)
    }
    const onDrop = (e: globalThis.DragEvent) => {
      if (!dragCarriesFiles(e.dataTransfer?.types)) return
      e.preventDefault()
      reset()
      uploadDropped(Array.from(e.dataTransfer?.files ?? []))
    }
    surface.addEventListener('dragenter', onDragEnter)
    surface.addEventListener('dragover', onDragOver)
    surface.addEventListener('dragleave', onDragLeave)
    surface.addEventListener('drop', onDrop)
    // A drag that ends elsewhere (on the desktop, escaped) sends the panel no dragleave.
    window.addEventListener('dragend', reset)
    window.addEventListener('drop', reset)
    return () => {
      reset()
      surface.removeEventListener('dragenter', onDragEnter)
      surface.removeEventListener('dragover', onDragOver)
      surface.removeEventListener('dragleave', onDragLeave)
      surface.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', reset)
      window.removeEventListener('drop', reset)
    }
  }, [takesPageDrop])
  const queue = useMemo(
    () => queueFor(items, view).filter((item) => !following.has(item.id) && !booking.has(item.id)),
    [items, view, following, booking],
  )
  // Removing several at once: the rows the focus view would let a person remove, in the list
  // views only. A row that leaves the view leaves the selection (useBulkSelection prunes).
  const removableIds = useMemo(
    () => (canWrite && view.kind !== 'missing' && itemsState === 'ready' ? queue.filter(offersRemoval).map((item) => item.id) : []),
    [canWrite, view.kind, itemsState, queue],
  )
  const removableSet = useMemo(() => new Set(removableIds), [removableIds])
  // The rows whose removal can be undone: what the bar's confirm and its Ångra may promise.
  const putBackIds = useMemo(() => new Set(queue.filter(removalCanBePutBack).map((item) => item.id)), [queue])
  const selection = useBulkSelection(removableIds)
  // What came in here and left for Dokument lately: named under the list, so it never just vanishes (PH 225).
  const routedAway = useMemo(() => recentlyRoutedAway(items, view).length, [items, view])
  // Saknar underlag works through bank purchases, not items: its own queue, newest first,
  // what needs a person before what is on its way (the order the view lists them in).
  const purchaseIds = useMemo(() => purchases.map((p) => p.id), [purchases])
  // Bumped when the company adds, changes or removes a portal: which suppliers have one changed.
  const [portalRevision, setPortalRevision] = useState(0)
  const { expectations, onTheWay } = useExpectations(purchasesState === 'ready', purchaseIds, portalRevision)
  const missingParts = useMemo(() => splitMissing(orderMissing(purchases), onTheWay), [purchases, onTheWay])
  // What the rail and the heading count: the purchases that need a person now.
  const missingNeedCount = purchasesState === 'ready' ? missingParts.needsYou.length : null
  // Portaler: the suppliers among them whose invoices wait behind a login, most purchases first.
  const portals = useMemo(() => portalRows(purchases, onTheWay), [purchases, onTheWay])
  // A row under Portaler is Saknar underlag for that supplier alone: the list, its queue and Väntas senare.
  const portal = view.kind === 'missing' ? (view.portal ?? null) : null
  const missing = useMemo(() => {
    const all = [...missingParts.needsYou, ...missingParts.onTheWay]
    return portal ? purchasesAtPortal(all, portal) : all
  }, [missingParts, portal])
  // Purchases that got their underlag here keep their row, marked, until the page is left
  // (crm#1479): nothing slides under the pointer, and a second file can join the same purchase.
  const [attachedHere, setAttachedHere] = useState<ReadonlyMap<string, AttachedHere>>(() => new Map())
  const purchasesRef = useRef(purchases)
  useEffect(() => {
    purchasesRef.current = purchases
  }, [purchases])
  const missingShown = useMemo(() => {
    const attached = [...attachedHere.values()].map((a) => a.purchase)
    return keepAttachedInPlace(missing, portal ? purchasesAtPortal(attached, portal) : attached)
  }, [missing, attachedHere, portal])
  const attachedFiles = useMemo(
    () => new Map([...attachedHere].map(([id, a]) => [id, a.files] as const)),
    [attachedHere],
  )
  const missingExpectations = useMemo(
    () => (portal && expectations ? expectations.filter((e) => e.portal?.vendor === portal) : expectations),
    [expectations, portal],
  )
  const portalUrl = portal ? (portals.find((row) => row.vendor === portal)?.url ?? null) : null
  // A portal the company added itself (not the directory's): its page can change or remove it.
  const companyPortal = useMemo(() => {
    const own = portal ? missing.find((p) => p.portal?.id)?.portal : null
    return own?.id ? { id: own.id, url: own.url } : null
  }, [missing, portal])
  const [editingPortal, setEditingPortal] = useState(false)
  const queueIds = useMemo(
    () => (view.kind === 'missing' ? missing.map((p) => p.id) : queue.map((i) => i.id)),
    [view.kind, missing, queue],
  )
  const missingContext = useMissingContext(view.kind === 'missing')
  // The list carries what is still in the inbox; the doors whose items are
  // all handled come from the server beside it.
  const doors = useMemo(() => doorsInUse(items, doorsUsed), [items, doorsUsed])
  // The connected mailbox's provider, read off its items (Gmail unless they
  // say Microsoft): the server reads it off the whole list, the rows on
  // screen stand in when it says nothing.
  const mailProvider = useMemo(() => listedMailProvider ?? mailProviderOf(items), [listedMailProvider, items])
  const doorName = useDoorName(mailProvider)
  // A one-click booking on its way needs nobody any more.
  const need = itemsState === 'ready' ? needCount(booking.size ? items.filter((item) => !booking.has(item.id)) : items) : null

  // When the queue changes under the focus view (an action finished, a
  // realtime refetch landed), the focused item stays while it is there;
  // otherwise the next one opens by itself, or the list comes back.
  // A link from Att göra (a Börja step) asks for one document, or the first
  // of the queue, in the focus view: opened once, when the list has loaded.
  // One that is not waiting any more leaves the list as it is. A document
  // still being read is not in Behöver dig yet: it opens in the door it came
  // through, where its row is (an upload's Visa, a hit in the palette).
  const wantedFocus = useRef<string | null>(searchParams.get(INKORG_FOCUS_QUERY))
  // A link that asks for a document while the page is showing (the palette, an
  // upload's Visa) arrives as a new address on the same page: the same request.
  const focusParam = searchParams.get(INKORG_FOCUS_QUERY)
  const [focusAsked, setFocusAsked] = useState(0)
  useEffect(() => {
    if (!focusParam || focusParam === wantedFocus.current) return
    wantedFocus.current = focusParam
    setFocusAsked((asked) => asked + 1)
  }, [focusParam])
  // Opened from Att bokföra (a document row): the way back leads there, with
  // its filter, and the list stays lit in the menu.
  const router = useRouter()
  const [returnTo, setReturnTo] = useState(() => (wantedFocus.current ? toBookReturnPath(searchParams.get(TO_BOOK_RETURN_PARAM)) : null))
  useClaimNavRow(INKORG_HREF, returnTo ? TO_BOOK_PATH : null)
  useEffect(() => {
    const wanted = wantedFocus.current
    if (!wanted || itemsState !== 'ready') return
    // The view that lists it first; the effect runs again with that view's queue.
    const home = wanted === INKORG_FOCUS_FIRST ? DEFAULT_VIEW : focusViewFor(items.find((item) => item.id === wanted))
    if (home && viewKey(home) !== viewKey(view)) {
      setView(home)
      setFocusId(null)
      return
    }
    wantedFocus.current = null
    const id = wanted === INKORG_FOCUS_FIRST ? (queueIds[0] ?? null) : queueIds.includes(wanted) ? wanted : null
    if (id) {
      setMotionState({ direction: 0, completed: false })
      setFocusId(id)
      scrollContentTop()
    } else if (returnTo) router.replace(returnTo)
    // The address keeps no stale focus: a reload shows the list, as before, in the view it opened.
    const url = new URL(window.location.href)
    url.searchParams.delete(INKORG_FOCUS_QUERY)
    url.searchParams.delete(TO_BOOK_RETURN_PARAM)
    if (view.kind === 'need') url.searchParams.delete(INKORG_VIEW_QUERY)
    else url.searchParams.set(INKORG_VIEW_QUERY, viewKey(view))
    window.history.replaceState(window.history.state, '', url)
  }, [itemsState, items, queueIds, view, returnTo, router, focusAsked])

  const previousQueue = useRef<string[]>(queueIds)
  useEffect(() => {
    const previous = previousQueue.current
    previousQueue.current = queueIds
    if (!focusId) return
    const next = focusAfterChange(previous, queueIds, focusId)
    if (next === focusId) return
    if (next === null) {
      setLastOpenedId(null)
      setFocusId(null)
      // Nothing left to decide: back to the list it was opened from.
      if (returnTo) router.push(returnTo)
      return
    }
    setMotionState({ direction: 1, completed: true })
    setFocusId(next)
    scrollContentTop()
    // Only the queue drives this; the focus it reads is the one the queue changed under.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueIds])

  const open = useCallback((id: string) => {
    setMotionState({ direction: 0, completed: false })
    setFocusId(id)
    scrollContentTop()
  }, [])

  const step = useCallback(
    (direction: 1 | -1) => {
      if (!focusId) return
      const next = neighbour(queueIds, focusId, direction)
      if (!next) return
      setMotionState({ direction, completed: false })
      setFocusId(next)
      scrollContentTop()
    },
    [focusId, queueIds],
  )

  const back = useCallback(() => {
    if (returnTo) {
      router.push(returnTo)
      return
    }
    setLastOpenedId(focusId)
    setFocusId(null)
  }, [focusId, returnTo, router])

  const chooseView = useCallback((next: InkorgView) => {
    setView(next)
    setFocusId(null)
    setLastOpenedId(null)
    setEditingPortal(false)
    // The view in the address, so a reload or a shared link opens it; no navigation, no server render.
    const url = new URL(window.location.href)
    if (next.kind === 'need') url.searchParams.delete(INKORG_VIEW_QUERY)
    else url.searchParams.set(INKORG_VIEW_QUERY, viewKey(next))
    window.history.replaceState(null, '', url)
  }, [])

  // The menu's Inkommande row while the page is showing: the list, in the view the row's
  // address names, as arriving from another page shows it. NavLink refreshes the page, or
  // navigates when only the query differs, and Next keeps it mounted: a document opened
  // here stayed open under the row, and the click did nothing visible.
  useNavClickTo(INKORG_HREF, (href) => {
    wantedFocus.current = null
    setReturnTo(null)
    chooseView(parseViewKey(new URL(href, window.location.origin).searchParams.get(INKORG_VIEW_QUERY)))
    scrollContentTop()
  })

  // Ångra on a removal's toast: the item is back in the queue, and back in focus, from the
  // left, when the focus view is open (as a one-click booking's Ångra brings its item back).
  const focusOpen = useRef(false)
  useEffect(() => {
    focusOpen.current = focusId !== null
  }, [focusId])
  const onRemovalUndone = useCallback(
    async (ids: string[]) => {
      await refresh()
      if (!focusOpen.current || ids.length !== 1) return
      setMotionState({ direction: -1, completed: false })
      setFocusId(ids[0])
      scrollContentTop()
    },
    [refresh],
  )
  const undoRemoval = useUndoRemoval(onRemovalUndone)

  const onDone = useCallback(
    async (item: InkorgItem, outcome: { leaves: boolean; payInBank?: PayInBankTarget; dropped?: boolean; putBack?: boolean; filed?: boolean }) => {
      const id = item.id
      if (outcome.payInBank) setPayInBank(outcome.payInBank)
      // Taken out of the Inkorg: said in a toast whose Ångra puts it back, when it can come back.
      // One that cannot gets no toast: its confirm already said it cannot be undone.
      // A Skatteverket letter kept in the archive says so (file_letter); Ångra puts it back the same way.
      if (outcome.dropped && outcome.putBack) toast({ title: outcome.filed ? t('file_letter_done') : t('drop_done'), action: undoRemoval([id]) })
      // "Klart" first, so the stage carries it as it leaves.
      if (outcome.leaves) setFinishingId(id)
      // The receipt it came with follows it onto its booking (lib/operations/inbox-companion.ts),
      // before the list is read again: the purchase is booked once, and the receipt never asks again.
      const receiptId = outcome.leaves && !outcome.dropped && item.pairing?.role === 'invoice' ? item.pairing.receipt_item_id : null
      if (receiptId) {
        setFollowing((current) => new Set(current).add(receiptId))
        const answer = await followCompanion(id, receiptId, locale === 'en' ? 'en' : 'sv')
        if (answer.status === 'waiting') {
          // Unpaid: the receipt is not left in the inbox, it waits with the invoice for the payment.
          const title = answer.reason === 'invoice_unpaid' ? t('companion_waiting_unpaid_title') : t('companion_waiting_title')
          toast({ title, description: t(`companion_waiting_${answer.reason}`) })
        } else if (answer.status === 'failed') {
          toast({ title: t('companion_failed_title'), description: answer.message || undefined, variant: 'destructive' })
        }
      }
      await refresh()
      if (receiptId) {
        setFollowing((current) => {
          const next = new Set(current)
          next.delete(receiptId)
          return next
        })
      }
      // An item that stays is read again (its new state); one that left needs nothing more.
      if (!outcome.leaves) setRevision((r) => r + 1)
      else window.setTimeout(() => setFinishingId((f) => (f === id ? null : f)), DONE_MARK_MS)
    },
    [refresh, locale, toast, t, undoRemoval],
  )

  // One click: the item leaves at once and the next one opens; the booking waits
  // BOOK_UNDO_MS in the browser for Ångra, then goes (fetch keepalive, so a closed
  // tab still sends it), and on the way out of the page whatever still waits is sent.
  const heldBookings = useRef(new Map<string, { body: OneClickBooking; timer: number }>())
  const release = useCallback((id: string) => {
    setBooking((current) => {
      if (!current.has(id)) return current
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }, [])

  // Another item's answer never closes the dialog of the one being confirmed.
  const closeVoucherConfirm = useCallback((id: string) => setVoucherConfirm((current) => (current?.itemId === id ? null : current)), [])

  const postBooking = useCallback(
    async (id: string, body: OneClickBooking & { acknowledged_warnings?: string[] }) => {
      const errorLocale = locale === 'en' ? 'en' : 'sv'
      try {
        const res = await fetch(BOOK_URL(id), {
          method: 'POST',
          keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = (await res.json().catch(() => null)) as { data?: InkorgBooked; error?: { code?: string; details?: { ask?: string } } } | null
        if (!res.ok || !json?.data) {
          notifySessionExpired(res)
          // Back in the queue, in focus; a date the books refuse opens its editor.
          release(id)
          setMotionState({ direction: -1, completed: false })
          setFocusId(id)
          // Lines the voucher guard questions: the warnings the refusal came
          // with are shown at once, with "Bokför ändå" for the same plan and
          // "Rätta raderna" for the editor. No toast: the dialog says it.
          const warnings = voucherWarningsOfRefusal(json)
          if (warnings) {
            setVoucherConfirm({ itemId: id, body, warnings })
            setRevision((r) => r + 1)
            return
          }
          closeVoucherConfirm(id)
          toast({ title: t('booking_failed'), description: getErrorMessage(json, { statusCode: res.status, locale: errorLocale }), variant: 'destructive' })
          const code = json?.error?.code ?? ''
          // A voucher refusal that names no warnings opens in the editor: the
          // person sees the lines and confirms or corrects them there. So
          // does a booking a block (Spärr) holds: a person books it there.
          if (
            PERIOD_REFUSALS.has(code) ||
            code === 'VOUCHER_NEEDS_CONFIRMATION' ||
            code === 'BOOKING_REVIEW_REQUIRED' ||
            (code === 'INKORG_BOOKING_NEEDS_ANSWER' && json?.error?.details?.ask === 'editor')
          ) {
            setEditorRequest({ itemId: id, nonce: Date.now() })
          }
          setRevision((r) => r + 1)
          return
        }
        closeVoucherConfirm(id)
        const booked = json.data
        if (booked.settled === false) {
          toast({ title: t('booking_registered_not_settled'), description: getErrorMessage({ error: booked.settlement_error }, { locale: errorLocale }), variant: 'destructive' })
        } else {
          // What was written: a registration the company books in its own Bokför step has no verifikat.
          const words = oneClickDoneWords(booked)
          toast({ title: t(words.title, { voucher: words.voucher }), ...(words.description ? { description: t(words.description) } : {}) })
        }
        await refresh()
        release(id)
      } catch {
        closeVoucherConfirm(id)
        toast({ title: t('booking_failed'), variant: 'destructive' })
        release(id)
      }
    },
    [closeVoucherConfirm, locale, refresh, release, t, toast],
  )

  const sendBooking = useCallback(
    async (id: string) => {
      const held = heldBookings.current.get(id)
      if (!held) return
      heldBookings.current.delete(id)
      window.clearTimeout(held.timer)
      await postBooking(id, held.body)
    },
    [postBooking],
  )

  // "Bokför ändå": the same plan again, with the codes the dialog showed. The
  // server checks again, so a new warning comes back to the same dialog.
  const confirmVoucherWarnings = useCallback(async () => {
    if (!voucherConfirm) return
    setConfirmingVoucher(true)
    try {
      await postBooking(voucherConfirm.itemId, { ...voucherConfirm.body, acknowledged_warnings: voucherConfirm.warnings.map((w) => w.code) })
    } finally {
      setConfirmingVoucher(false)
    }
  }, [postBooking, voucherConfirm])

  // "Rätta raderna": the item's editor, prefilled.
  const correctVoucherLines = useCallback(() => {
    // Not while "Bokför ändå" is on its way: its answer decides what opens.
    if (!voucherConfirm || confirmingVoucher) return
    setEditorRequest({ itemId: voucherConfirm.itemId, nonce: Date.now() })
    setVoucherConfirm(null)
  }, [voucherConfirm, confirmingVoucher])
  // The held booking's timer and the page's exit read the newest sendBooking (a new refresh).
  const sendBookingRef = useRef(sendBooking)
  useEffect(() => {
    sendBookingRef.current = sendBooking
  }, [sendBooking])

  // registersOnly: the click registers a supplier invoice the company books in its own Bokför step.
  const bookInOneClick = useCallback(
    (item: InkorgItem, body: OneClickBooking, registersOnly: boolean) => {
      const id = item.id
      if (heldBookings.current.has(id)) return
      const timer = window.setTimeout(() => void sendBookingRef.current(id), BOOK_UNDO_MS)
      heldBookings.current.set(id, { body, timer })
      setBooking((current) => new Set(current).add(id))
      toast({
        title: registersOnly ? t('registration_pending') : t('booking_pending'),
        duration: BOOK_UNDO_MS,
        action: (
          <ToastAction
            altText={t('undo')}
            onClick={() => {
              const held = heldBookings.current.get(id)
              if (!held) return
              window.clearTimeout(held.timer)
              heldBookings.current.delete(id)
              // Nothing was sent: the item is back, in focus, from the left.
              release(id)
              setMotionState({ direction: -1, completed: false })
              setFocusId(id)
              scrollContentTop()
            }}
          >
            {t('undo')}
          </ToastAction>
        ),
      })
    },
    [release, t, toast],
  )

  // Leaving the page (a closed tab, another page) sends what still waits for Ångra,
  // through the ref, so a new sendBooking never flushes them early.
  useEffect(() => {
    const held = heldBookings.current
    const flush = () => {
      for (const id of [...held.keys()]) void sendBookingRef.current(id)
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [])

  // A purchase got its underlag: "Klart" while it leaves, then the list is read
  // again and the next one opens by itself (the queue effect above).
  const onPurchaseAttached = useCallback(
    async (purchaseId: string, fileName: string) => {
      // Read before the refresh takes it out of the list; a second file finds it kept already.
      const purchase = purchasesRef.current.find((p) => p.id === purchaseId)
      setAttachedHere((current) => {
        const known = purchase ?? current.get(purchaseId)?.purchase
        return known ? noteAttached(current, known, fileName) : current
      })
      setFinishingId(purchaseId)
      await refresh()
      window.setTimeout(() => setFinishingId((f) => (f === purchaseId ? null : f)), DONE_MARK_MS)
    },
    [refresh],
  )

  // Ångra released it: it is back in the list, and back in focus, from the left, when the
  // focus view is open.
  const focusedMissing = useRef(false)
  useEffect(() => {
    focusedMissing.current = focusId !== null && view.kind === 'missing'
  }, [focusId, view.kind])
  const onPurchaseReleased = useCallback(
    async (purchaseId: string) => {
      setAttachedHere((current) => noteReleased(current, purchaseId))
      await refresh()
      if (!focusedMissing.current) return
      setMotionState({ direction: -1, completed: false })
      setFocusId(purchaseId)
      scrollContentTop()
    },
    [refresh],
  )

  const { attach, busyId } = useAttachUnderlag({
    onAttached: onPurchaseAttached,
    onReleased: onPurchaseReleased,
    onFiled: refresh,
  })

  // "Fakturan finns i en portal": the purchase's supplier becomes a portal, read again so this
  // purchase and every other one from the supplier lead with it, and Portaler lists it.
  const portalLocale = locale === 'en' ? 'en' : 'sv'
  const savePortal = useCallback(
    async (purchaseId: string, url: string) => {
      const answer = await addPortal(purchaseId, url, portalLocale)
      if (!answer.ok) {
        toast({ title: t('portal_save_failed'), description: answer.message || undefined, variant: 'destructive' })
        return false
      }
      await refresh()
      setPortalRevision((r) => r + 1)
      toast({ title: t('portal_added', { vendor: answer.data.vendor_name }) })
      return true
    },
    [portalLocale, refresh, t, toast],
  )

  const saveCompanyPortal = useCallback(
    async (id: string, url: string) => {
      const answer = await changePortal(id, url, portalLocale)
      if (!answer.ok) {
        toast({ title: t('portal_save_failed'), description: answer.message || undefined, variant: 'destructive' })
        return false
      }
      await refresh()
      setEditingPortal(false)
      toast({ title: t('portal_updated', { vendor: answer.data.vendor_name }) })
      return true
    },
    [portalLocale, refresh, t, toast],
  )

  const removeCompanyPortal = useCallback(
    async (id: string, vendor: string) => {
      const answer = await removePortal(id, portalLocale)
      if (!answer.ok) {
        toast({ title: t('portal_save_failed'), description: answer.message || undefined, variant: 'destructive' })
        return
      }
      // Its purchases are plain Saknar underlag again: that is where they are now.
      chooseView({ kind: 'missing' })
      await refresh()
      setPortalRevision((r) => r + 1)
      toast({ title: t('portal_removed', { vendor }) })
    },
    [chooseView, portalLocale, refresh, t, toast],
  )

  // The focus view's keys: J / K (or the arrows) step, Esc goes back.
  useEffect(() => {
    if (!focusId) return
    const onKey = (event: KeyboardEvent) => {
      const action = focusKeyAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        targetIsEditable: isEditable(event.target),
        overlayOpen: overlayOpen(),
      })
      if (!action) return
      event.preventDefault()
      if (action === 'back') back()
      else step(action === 'next' ? 1 : -1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focusId, back, step])

  const viewLabel =
    view.kind === 'need'
      ? t('view_need')
      : view.kind === 'missing'
        ? (view.portal ?? t('view_missing'))
        : doorName(view.door)
  const viewLead =
    view.kind === 'need'
      ? t('view_need_lead')
      : view.kind === 'missing'
        ? view.portal
          ? t('view_portal_lead', { vendor: view.portal })
          : t('view_missing_lead')
        : t('view_door_lead')
  const focused = focusId !== null && queueIds.includes(focusId)

  // In Saknar underlag a file that misses its target must not open in the tab instead: the
  // purchase in focus takes it, wherever on the page it landed; over the list, the person is
  // told to drop it on the purchase. Rows and the focus stage take their own drops first.
  const missingDropGuard =
    view.kind === 'missing'
      ? {
          onDragOver: (e: DragEvent) => {
            if (dragCarriesFiles(e.dataTransfer?.types)) e.preventDefault()
          },
          onDrop: (e: DragEvent) => {
            if (!dragCarriesFiles(e.dataTransfer?.types)) return
            e.preventDefault()
            const files = Array.from(e.dataTransfer.files ?? [])
            if (!canWrite) return
            if (focused && focusId) void attach(focusId, files)
            else toast({ title: t('missing_drop_on_row') })
          },
        }
      : {}

  return (
    <div {...missingDropGuard}>
      {/* Shown only while files are dragged over the panel: the page keeps no drop box at rest. */}
      {dropRect &&
        createPortal(
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-[70] flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/85"
            style={{ top: dropRect.top, left: dropRect.left, width: dropRect.width, height: dropRect.height }}
          >
            <div className="flex flex-col items-center gap-2 text-center">
              <ArrowUpTrayIcon className="h-8 w-8 text-primary" />
              <p className="text-sm font-medium text-foreground">{t('page_drop_surface_prompt')}</p>
              <p className="text-xs text-muted-foreground">{t('page_drop_surface_hint')}</p>
            </div>
          </div>,
          document.body,
        )}
      <PageHeader
        title={t('title')}
        // A viewer uploads nothing and adds no mailbox: neither button is offered.
        action={canWrite ? <UploadButton upload={inboxUpload} /> : undefined}
        help={
          <HelpPopover>
            <p>{t('help_body')}</p>
            <p className="mt-2">{t('help_missing')}</p>
            <p className="mt-2">{t('help_portals')}</p>
            <p className="mt-2">{t('help_expected')}</p>
          </HelpPopover>
        }
      />

      <div className={WORK_AREA_CLASS}>
        {/* The list's toolbar; a review of one document has the page to itself. */}
        {!focused && (
          <InkorgToolbar
            view={view}
            onView={chooseView}
            needCount={need}
            missingCount={missingNeedCount}
            doors={doors}
            portals={portals}
            mailProvider={mailProvider}
            onAddMailbox={canWrite ? () => { setAddLoaded(true); setAddOpen(true) } : undefined}
          />
        )}

        <div className="min-w-0">
          {/* Mailed files that were not saved, and why: above every view, the inbox's own news. Kept
              mounted under a review, so going back neither reads it again nor opens a closed list. */}
          <UnsavedArrivalsLine className={cn('mb-4', focused && 'hidden')} onOpenItem={open} canOpenItem={(id) => queueIds.includes(id)} />
          {focused && focusId ? (
            <InkorgFocus
              ids={queueIds}
              focusId={focusId}
              motionState={motionState}
              // Opened from Att bokföra, the way back is named after it.
              viewLabel={returnTo ? tToBook('title') : viewLabel}
              onStep={step}
              onBack={back}
              renderStage={(id) => {
                if (view.kind === 'missing') {
                  const purchase = missing.find((p) => p.id === id)
                  return purchase ? (
                    <MissingFocusStage
                      purchase={purchase}
                      decision={missingDecision(purchase, missingContext.routes, missingContext.handoff)}
                      handoff={missingContext.handoff}
                      busy={busyId === purchase.id}
                      finishing={finishingId === purchase.id}
                      onFiles={(files) => void attach(purchase.id, files)}
                      canWrite={canWrite}
                      onAddPortal={canWrite ? (url) => savePortal(purchase.id, url) : undefined}
                    />
                  ) : null
                }
                const item = queue.find((i) => i.id === id)
                return item ? (
                  <FocusStage
                    item={item}
                    companion={companionOf(item, items)}
                    revision={revision}
                    finishing={finishingId === item.id}
                    finePrint={finePrint}
                    onFinePrint={setFinePrint}
                    onBankMatch={onBankMatch}
                    onDone={(outcome) => onDone(item, outcome)}
                    startable={startable}
                    ownerAccount={ownerAccount}
                    paymentAccounts={paymentAccounts}
                    onBack={back}
                    onBook={(body, registersOnly) => bookInOneClick(item, body, registersOnly)}
                    canWrite={canWrite}
                    openEditor={editorRequest?.itemId === item.id ? editorRequest.nonce : null}
                  />
                ) : null
              }}
            />
          ) : (
            <section aria-labelledby="inkorg-view-heading" className="animate-fade-in">
              <ViewHeading
                id="inkorg-view-heading"
                title={viewLabel}
                lead={viewLead}
                titleHidden={view.kind === 'need' || (view.kind === 'missing' && !view.portal)}
                aside={
                  portal && portalUrl ? (
                    // The portal's two ways to the invoices, as each of its purchases offers them; a
                    // portal the company added also has its quiet Ändra.
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {companyPortal && canWrite && (
                        <button
                          type="button"
                          onClick={() => setEditingPortal((open) => !open)}
                          aria-expanded={editingPortal}
                          className={cn(QUIET_LINK_CLASS, 'mr-2')}
                        >
                          {t('portal_edit')}
                        </button>
                      )}
                      <Button asChild variant="outline">
                        <a href={portalUrl} target="_blank" rel="noopener noreferrer">
                          {t('action_open_portal', { vendor: portal })}
                          <ArrowTopRightOnSquareIcon aria-hidden="true" className="ml-1 h-3.5 w-3.5" />
                        </a>
                      </Button>
                      {missingContext.handoff && (
                        <FetchWithAiButton clients={missingContext.handoff.clients} variant="outline" />
                      )}
                    </div>
                  ) : undefined
                }
              />
              {portal && companyPortal && canWrite && editingPortal && (
                <PortalLinkForm
                  key={companyPortal.id}
                  className="-mt-2 mb-6 max-w-xl"
                  initialUrl={companyPortal.url}
                  onSave={(url) => saveCompanyPortal(companyPortal.id, url)}
                  onCancel={() => setEditingPortal(false)}
                  onRemove={() => removeCompanyPortal(companyPortal.id, portal)}
                />
              )}
              {view.kind === 'missing' ? (
                <MissingUnderlagList
                  portal={portal ?? undefined}
                  purchases={missingShown}
                  attached={attachedFiles}
                  state={purchasesState}
                  routes={missingContext.routes}
                  onTheWay={onTheWay}
                  expectations={missingExpectations}
                  busyId={busyId}
                  lastOpenedId={lastOpenedId}
                  onOpen={open}
                  onFiles={(purchaseId, files) => {
                    // A drop from a read-only member attaches nothing.
                    if (canWrite) void attach(purchaseId, files)
                  }}
                  onRetry={() => void refresh()}
                />
              ) : (
                <>
                  <InkorgList
                    view={view}
                    items={queue}
                    state={itemsState}
                    onOpen={open}
                    onRetry={() => void refresh()}
                    lastOpenedId={lastOpenedId}
                    bankMatches={bankMatches}
                    selection={canWrite ? selection : undefined}
                    selectableIds={removableSet}
                  />
                  <RemoveSeveralBar selection={selection} selectableCount={removableIds.length} putBackIds={putBackIds} onRemoved={refresh} />
                  {itemsState === 'ready' && routedAway > 0 && (
                    <p className="mt-4 text-xs leading-5 text-muted-foreground">
                      {t('routed_away', { count: routedAway })}{' '}
                      <Link href="/arkiv" className={QUIET_LINK_CLASS}>
                        {t('routed_away_open')}
                      </Link>
                    </p>
                  )}
                  {/* The way back for what was removed by mistake, for whoever may remove. */}
                  {canWrite && itemsState === 'ready' && (
                    <div className="mt-4">
                      <RemovedItemsLink onRestored={refresh} />
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      </div>

      {addLoaded ? <AddMailboxDialog open={addOpen} onOpenChange={setAddOpen} /> : null}
      <PayInBankDialog target={payInBank} onClose={() => setPayInBank(null)} />
      <VoucherWarningsDialog
        warnings={voucherConfirm?.warnings ?? null}
        processing={confirmingVoucher}
        onCancel={correctVoucherLines}
        onConfirm={() => void confirmVoucherWarnings()}
      />
    </div>
  )
}
