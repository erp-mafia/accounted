'use client'

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { useNavClickTo } from '@/components/dashboard/nav-click'
import { PROPOSALS_READ, useNextStepRows } from '@/components/bookkeeping/use-next-step-rows'
import { useFocusActions } from '@/components/inkorg/use-focus-actions'
import { usePreviousSystemRowsNotice } from '@/components/transactions/PreviousSystemRowsNotice'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { isEditableTarget, isOverlayBlocking } from '@/lib/hooks/detail-pager-guards'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import type { InkorgStartable } from '@/lib/inkorg/decision'
import { INKORG_HREF, LEGACY_INBOX_HREF } from '@/lib/inkorg/flag'
import { focusAfterChange, focusPosition, neighbour } from '@/lib/inkorg/focus'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import { IGNORED_ROWS_HREF } from '@/lib/transactions/history-filter'
import type { ReadyMatch } from '@/lib/transactions/ready-matches'
import {
  inboxKeyAction,
  paneOf,
  rowKeyOfItem,
  rowKeys,
  rowsByKey,
  withoutItems,
  type DecisionPane as Pane,
} from '@/lib/worklist/decision-inbox'
import { DECISION_INBOX_PATH, DECISION_INBOX_ROW_PARAM, decisionInboxHref, parseRowKey, proposalReviewHref } from '@/lib/worklist/decision-inbox-address'
import { exactTransactionIds } from '@/lib/worklist/next-step-list'
import { cn } from '@/lib/utils'
import { DecisionList, rowElementId } from './DecisionList'
import type { PaneContext } from './pane-context'
import { useRowActions } from './use-row-actions'

// The pane and what it opens load once a row is opened: the list is the first view.
const DecisionPane = dynamic(() => import('./DecisionPane').then((mod) => mod.DecisionPane), { ssr: false })
const ReadyMatchesDialog = dynamic(() => import('@/components/bookkeeping/ReadyMatchesDialog').then((mod) => mod.ReadyMatchesDialog))

/** From this width of the page itself (never the window's) the open row sits beside the list. */
const BESIDE_MIN_PX = 768

/** Back to the top of the content: the panel scrolls on desktop, the window on a phone. */
function scrollContentTop() {
  document.getElementById('main-content')?.scrollTo({ top: 0 })
  window.scrollTo({ top: 0 })
}

/** Whether the page is wide enough for the pane beside the list, kept in step with its width. */
function useBeside(): [(el: HTMLDivElement | null) => void, boolean] {
  const [el, setEl] = useState<HTMLDivElement | null>(null)
  const [beside, setBeside] = useState(false)
  useEffect(() => {
    if (!el) return
    const update = () => setBeside(el.getBoundingClientRect().width >= BESIDE_MIN_PX)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [el])
  return [setEl, beside]
}

/** The row whose button has the focus, by its key. */
function focusedRowKey(): string | null {
  const active = document.activeElement
  return active instanceof HTMLElement ? (active.dataset.inboxRow ?? null) : null
}

function focusRow(key: string) {
  document.getElementById(rowElementId(key))?.focus({ preventScroll: false })
}

interface DecisionInboxProps {
  /** Inkommande is the new page for the company: a document opens in the pane as it opens there. */
  documentsInPane: boolean
  /** The question list is switched on: its open questions are rows under Svara. */
  questionsEnabled: boolean
  startable?: InkorgStartable
  ownerAccount?: string | null
  paymentAccounts?: readonly InkorgPaymentAccount[]
}

/**
 * Inkorg, the decision inbox (lib/worklist/decision-inbox.ts): every
 * decision that waits for the person, from every source, one row per affär
 * under the verb of its next step, worked down like a mail inbox. A row opens
 * beside the list (on a phone in its place, with the way back), in the pane
 * of its kind, which decides it through the doors its own page uses; a row
 * that is decided leaves the list and the next one opens. Wide, the first row
 * opens by itself. J and K (or the arrows) step, Esc closes the row, Enter
 * opens the row in focus.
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

function DecisionInboxInner({ documentsInPane, questionsEnabled, startable, ownerAccount = null, paymentAccounts }: DecisionInboxProps) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const router = useRouter()
  const searchParams = useSearchParams()
  const { canWrite } = useCanWrite()
  const read = useNextStepRows({ questionsEnabled })
  const { toBook, proposalCount, loading, failed, retry } = read
  const inboxBase = documentsInPane ? INKORG_HREF : LEGACY_INBOX_HREF
  const items = useMemo(() => new Map(toBook.inboxItems.map((item) => [item.id, item])), [toBook.inboxItems])
  const [rootRef, beside] = useBeside()

  // What a decision touches is read again, by the kind of row decided; the menu's counts follow.
  const refreshFor = async (kind: Pane['kind']) => {
    const reads: Record<Pane['kind'], Array<() => Promise<unknown>>> = {
      document: [toBook.refreshDocuments, toBook.refreshBankRows, read.refreshSupplierInvoices, read.refreshProposals],
      missing: [toBook.refreshBankRows, toBook.refreshDocuments, read.refreshPurchases],
      bank: [toBook.refreshBankRows, toBook.refreshDocuments, read.refreshPurchases],
      skattekonto: [toBook.refreshSkattekonto],
      supplier_invoice: [read.refreshSupplierInvoices, toBook.refreshBankRows],
      question: [read.refreshQuestions, read.refreshProposals],
      proposal: [read.refreshProposals, toBook.refreshBankRows, toBook.refreshDocuments, read.refreshSupplierInvoices],
      task: [toBook.refreshDocuments],
    }
    await Promise.all(reads[kind].map((readAgain) => readAgain()))
    refreshWorklistBadges()
  }
  // The panes hold on to `handled` across renders (a timer, a dialog): one function that calls the newest reads.
  const refreshRef = useRef(refreshFor)
  useEffect(() => {
    refreshRef.current = refreshFor
  })
  const handled = useCallback((kind: Pane['kind']) => refreshRef.current(kind), [])

  const [openKey, setOpenKey] = useState<string | null>(() => parseRowKey(searchParams.get(DECISION_INBOX_ROW_PARAM)))
  const [onTheWayOpen, setOnTheWayOpen] = useState(false)

  // An opened document's answers: Inkommande's own (one click held for Ångra, the voucher guard, Jag betalar i banken).
  const listRef = useRef(read.list)
  useEffect(() => {
    listRef.current = read.list
  }, [read.list])
  const bringBack = useCallback((itemId: string) => {
    const key = rowKeyOfItem(listRef.current, itemId)
    if (key) setOpenKey(key)
  }, [])
  const refreshDocuments = useCallback(() => refreshRef.current('document'), [])
  const onRemovalUndone = useCallback(
    async (ids: string[]) => {
      await refreshRef.current('document')
      if (ids.length === 1) bringBack(ids[0])
    },
    [bringBack],
  )
  const focusActions = useFocusActions({ refresh: refreshDocuments, bringBack, onRemovalUndone })
  const hiddenItems = useMemo(() => new Set([...focusActions.booking, ...focusActions.following]), [focusActions.booking, focusActions.following])
  const list = useMemo(() => withoutItems(read.list, hiddenItems), [read.list, hiddenItems])

  const rowActions = useRowActions({ items, refreshBankRows: toBook.refreshBankRows, refreshDocuments: toBook.refreshDocuments })

  const keys = useMemo(() => rowKeys(list, onTheWayOpen), [list, onTheWayOpen])
  const byKey = useMemo(() => rowsByKey(list), [list])
  const openRow = openKey ? (byKey.get(openKey) ?? null) : null
  const pane = openRow ? paneOf(openRow) : null
  const empty = list.groups.length === 0 && list.onTheWay.length === 0

  // The address names the open row, so a reload or a shared link opens it; no navigation, no server render.
  useEffect(() => {
    const url = new URL(window.location.href)
    if (openKey) url.searchParams.set(DECISION_INBOX_ROW_PARAM, openKey)
    else url.searchParams.delete(DECISION_INBOX_ROW_PARAM)
    if (url.href !== window.location.href) window.history.replaceState(null, '', url)
  }, [openKey])

  // Once the list has loaded: the row the address asked for, or, where it waits no more, the
  // proposal's or the question's own page; with nothing asked, the first row on a wide page.
  const settled = useRef(false)
  useEffect(() => {
    if (loading || failed || settled.current) return
    settled.current = true
    const asked = openKey
    if (asked && byKey.has(asked)) {
      if (list.onTheWay.some((row) => row.key === asked)) setOnTheWayOpen(true)
      return
    }
    if (asked?.startsWith('op:')) {
      router.replace(proposalReviewHref(asked.slice(3)))
      return
    }
    if (asked?.startsWith('q:') && questionsEnabled) {
      router.replace('/questions')
      return
    }
    setOpenKey(beside ? (keys[0] ?? null) : null)
  }, [loading, failed, openKey, byKey, list.onTheWay, keys, beside, router, questionsEnabled])

  // A decided row leaves the list: the next one opens by itself (the one after it, else the one before).
  const previousKeys = useRef<string[]>(keys)
  useEffect(() => {
    const previous = previousKeys.current
    previousKeys.current = keys
    if (!settled.current || !openKey || byKey.has(openKey) || previous.length === 0) return
    setOpenKey(focusAfterChange(previous, keys, openKey))
    // Only the list drives this; the open row it reads is the one the list changed under.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys])

  const open = useCallback(
    (key: string) => {
      setOpenKey(key)
      if (!beside) scrollContentTop()
    },
    [beside],
  )
  const close = useCallback(() => {
    const was = openKey
    setOpenKey(null)
    // Back on the list (a phone), at the row it was opened from.
    if (was) window.requestAnimationFrame(() => focusRow(was))
  }, [openKey])
  const step = useCallback(
    (direction: 1 | -1) => {
      const from = openKey ?? focusedRowKey()
      const to = from ? neighbour(keys, from, direction) : (keys[0] ?? null)
      if (!to) return
      focusRow(to)
      if (beside || openKey) open(to)
    },
    [beside, keys, open, openKey],
  )

  // The keys: J and K (the arrows) step, Esc closes; Enter is the focused row's own button.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = inboxKeyAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        targetIsEditable: isEditableTarget(event.target),
        overlayOpen: isOverlayBlocking(document),
      })
      if (!action) return
      if (action === 'close') {
        if (!openKey) return
        event.preventDefault()
        close()
        return
      }
      event.preventDefault()
      step(action === 'next' ? 1 : -1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close, openKey, step])

  // The menu's Inkorg row while the page is showing: the list as arriving shows it.
  useNavClickTo(DECISION_INBOX_PATH, () => {
    setOpenKey(beside ? (keys[0] ?? null) : null)
    scrollContentTop()
  })

  // The exact matches under Koppla: one press opens the ready-made matches' review with them.
  const exact = useMemo(() => exactTransactionIds(list), [list])
  const [reviewing, setReviewing] = useState<readonly ReadyMatch[] | null>(null)
  const pressExact = () => {
    const chosen = new Set(exact)
    setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))
  }

  // Bank rows from before the imported books end: the line and the confirm Att bokföra and
  // Bankrader show, the page's one attention line. Not asked while exact matches wait for their press.
  const bankRowCount = useMemo(() => toBook.rows.filter((r) => r.kind === 'bank').length, [toBook.rows])
  const previousSystemNotice = usePreviousSystemRowsNotice({
    openRowCount: (canWrite && exact.length > 0) || toBook.readyPending ? 0 : bankRowCount,
    onMarked: () => void toBook.refreshBankRows(),
    onShowIgnored: () => router.push(IGNORED_ROWS_HREF),
  })

  const ctx: PaneContext | null = openRow
    ? {
        row: openRow,
        read,
        items,
        documentsInPane,
        inboxBase,
        startable,
        ownerAccount,
        paymentAccounts,
        canWrite,
        rowActions,
        focusActions,
        backHref: decisionInboxHref(openRow.key),
        handled,
        close,
      }
    : null
  const shownPane =
    ctx && pane ? (
      <DecisionPane pane={pane} ctx={ctx} position={focusPosition(keys, openRow?.key ?? null)} beside={beside} onStep={step} />
    ) : null

  return (
    <div ref={rootRef} className="space-y-4">
      <PageHeader
        title={t('title')}
        help={<HelpPopover>{t('help')}</HelpPopover>}
        // What came in, newest first, is Inkommande's: one press away.
        action={
          <Button asChild variant="outline" size="toolbar">
            <Link href={inboxBase}>{t('incoming_link')}</Link>
          </Button>
        }
      />

      {!loading && !failed && previousSystemNotice}

      {failed ? (
        <LoadError title={tGroups('load_error')} onRetry={() => void retry()} />
      ) : loading ? (
        <TableSkeleton rows={6} />
      ) : empty ? (
        <EmptyState tone="done" title={tGroups('empty_title')} description={tGroups('empty_description')} />
      ) : (
        <div className={cn(beside && 'grid grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)] items-start gap-6')}>
          {(beside || !shownPane) && (
            <DecisionList
              list={list}
              openKey={openRow?.key ?? null}
              compact={beside}
              onOpen={open}
              proposalCount={proposalCount}
              proposalsRead={PROPOSALS_READ}
              exactCount={canWrite ? exact.length : 0}
              onPressExact={pressExact}
              onTheWayOpen={onTheWayOpen}
              onToggleOnTheWay={() => setOnTheWayOpen((was) => !was)}
            />
          )}
          {beside ? (
            <section
              aria-label={t('pane_label')}
              className="sticky top-14 max-h-[calc(100dvh-5.5rem)] min-w-0 overflow-y-auto border-l-hairline pb-6 pl-6"
            >
              {shownPane ?? <p className="pt-16 text-center text-[13px] text-muted-foreground">{t('pick_row')}</p>}
            </section>
          ) : (
            shownPane
          )}
        </div>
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
      {rowActions.confirmDialog}
      {focusActions.dialogs}
    </div>
  )
}
