'use client'

import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { outcomeToast } from '@/components/common/outcome-toast'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { useRowFailure } from '@/components/ui/row-failure'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { booksInvoicesOnIssue } from '@/lib/bookkeeping/booking-mode'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useBulkSelection, type BulkSelection } from '@/lib/hooks/use-bulk-selection'
import { runBulkCommit, type BulkCommitItemResult } from '@/lib/pending-operations/bulk-commit-run'
import { skipsDuplicateCheck } from '@/lib/pending-operations/duplicate-skip'
import { SECOND_PRESS_HELD, SECOND_PRESS_IDLE, pressSecond, type SecondPressState } from '@/lib/pending-operations/second-press'
import { chunkIds, type SharedAcknowledgmentGroup } from '@/lib/pending-operations/shared-acknowledgment'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { createClient } from '@/lib/supabase/client'
import { proposalReviewHref } from '@/lib/worklist/decision-inbox-address'
import type { PendingOperation } from '@/types'
import { refreshChartAfter } from '../approval-outcome'
import type { ApprovalFailure } from '../approval-results'
import type { RejectFeedback } from '../ProposalReview'
import { pickSpotCheck, SPOT_CHECK_SIZE, type SpotCheckReason } from '../spot-check'
import { complianceWarningOf } from '../vocabulary'
import {
  acknowledgedGroupsOf,
  bulkActionKey,
  bulkCommitOrder,
  bulkKeyOf,
  bulkOutcome,
  bulkRejectToast,
  countByActionKey,
  isBulkSelectable,
  type BulkOrigin,
  type BulkRejectSummary,
} from './bulk-model'

type RowFailureApi = ReturnType<typeof useRowFailure>

export interface BulkApprovalOptions {
  /** The proposals of the view, in the list's order: what the selection and its shift ranges walk. */
  ops: readonly PendingOperation[]
  /** Every proposal the list read, the ones a filter hides included: a finished run counts what it left out from them. Defaults to `ops`. */
  allOps?: readonly PendingOperation[]
  /** The list shows the waiting queue: the spot check opens only there. */
  active: boolean
  /** The spot check before approving all, kept by the caller (the address may hold it). */
  spotCheck: boolean
  setSpotCheck: (on: boolean) => void
  /** A run (with the proposals it approved) or a rejection is done: the list (and what counts it) is read again. */
  onSettled: (approved: string[]) => void
  /** What a run left undone, per proposal, so its row says why. */
  onUndone: (failures: Array<{ id: string; failure: ApprovalFailure }>) => void
  /** The outcome's way to the first proposal the run left out on purpose. Defaults to its full review. */
  reviewOne?: (id: string) => void
  /** A bulk rejection went through. Defaults to `onSettled`. */
  onRejected?: () => void
  /**
   * Where a failed rejection is said (under the reasons, keyed 'bulk'). A
   * list that rejects one proposal too passes its own, so one rejection's
   * start clears the other's line as before; left out, the hook keeps one.
   */
  rejectFailure?: RowFailureApi
  /**
   * Whether `ops` is what the person asked for right now. A list that follows
   * its search field a moment later says no until it has: a bulk decision
   * pressed in between does nothing, so it never takes a proposal the search
   * is about to hide. Left out, every press counts.
   */
  listed?: () => boolean
}

export interface BulkApproval {
  /** The proposals of the view a bulk approval may take (isBulkSelectable). */
  eligible: PendingOperation[]
  /** The selection, of eligible proposals only. */
  selection: BulkSelection
  selectedOps: PendingOperation[]
  /** Proposals of the view that wait but no bulk approval takes: each is reviewed on its own. */
  excluded: number
  /** Those of them that skip the check for double booking: the approve-all panel says so. */
  duplicateSkips: number
  /** What approving everything does, per bulkActionKey. */
  breakdown: Array<[string, number]>
  /** The kinds with two or more, for the "all of this type" picks. */
  typeCounts: Array<[string, number]>
  committing: boolean
  /** The button the running approval was pressed on: it shows the progress. */
  runFrom: BulkOrigin | null
  /** The button armed by its first press, with what it does open beside it. */
  armedFrom: BulkOrigin | null
  rejectOpen: boolean
  /** The bulk rejection's own request is running. */
  rejecting: boolean
  /** Why the last bulk rejection failed, said under its reasons. */
  rejectFailure: string | null
  spotCheckOpen: boolean
  spotSample: Array<{ op: PendingOperation; reason: SpotCheckReason }>
  /** The bulk bar, for the panels above it. */
  barRef: RefObject<HTMLDivElement | null>
  /** The top bar's approve-all, for the panel under it. */
  topRef: RefObject<HTMLButtonElement | null>
  panelTitleId: string
  /** A press on a bulk Godkänn: the first arms it, the second (or Enter) approves. */
  press: (from: BulkOrigin) => void
  /** The top bar's approve-all in the list: the spot check first when more wait than it shows. */
  pressFromList: () => void
  toggleReject: () => void
  closePanel: () => void
  /** "All of this type": the eligible proposals of one bulkActionKey. */
  selectAllOfType: (key: string) => void
  rejectSelected: (feedback: RejectFeedback) => Promise<void>
  /** A bulk Godkänn's words: its progress while it runs, the second press's while armed; `reserve` keeps the button's width. */
  labelOf: (from: BulkOrigin, idle: string, count: number) => { shown: string; reserve: string }
}

/**
 * Approving several proposals at once, as Att godkänna (/pending) does it:
 * a selection of the proposals that may go together, the approve-all press
 * with the spot check before a large batch, the second press that approves
 * (second-press.ts, held while its summary is read), the routine high-risk
 * groups one acknowledgment covers, the run to the end (bulk-commit-run.ts)
 * with each proposal's outcome said on its row, and the bulk rejection with
 * its reasons. The Inkorg's Godkänn group uses the same hook, so both lists
 * take the same proposals and say the same things.
 */
export function useBulkApproval(options: BulkApprovalOptions): BulkApproval {
  const { ops, allOps = ops, active, spotCheck, setSpotCheck, onSettled, onUndone } = options
  const onRejected = options.onRejected ?? (() => onSettled([]))
  const t = useTranslations('pending')
  const tCommon = useTranslations('common')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const router = useRouter()
  const { toast } = useToast()
  const companyId = useCompanyOptional()?.company?.id ?? null
  // Whether the "Bokför utkasten" toast CTA leads anywhere: bulk Bokför on
  // /invoices only selects drafts when the company books at issue. Under
  // kontantmetoden or deferred booking (#967) the CTA would be a dead end,
  // so it stays suppressed (false until settings load: suppressing is the
  // safe direction, the neutral hint sentence still shows).
  // Derived from the session-cached settings row (lib/reference-data); false
  // until the row is available, suppressing being the safe direction.
  const { settings: companySettings } = useCompanySettings()
  const invoiceDraftsCtaUseful = companySettings ? booksInvoicesOnIssue(companySettings) : false
  const ownRejectFailure = useRowFailure()
  const rejectFailure = options.rejectFailure ?? ownRejectFailure

  const [committing, setCommitting] = useState(false)
  const [runFrom, setRunFrom] = useState<BulkOrigin | null>(null)
  // Proposals with an outcome so far in a running bulk approval.
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [rejecting, setRejecting] = useState(false)
  // The panel a bulk decision opens on the spot (AnchoredPanel), never a
  // dialog: an approval armed by its first press, with what it does beside
  // the button, or the reasons of a rejection. It belongs to the proposals it
  // was opened for (`key`): another selection, or a refetch that changes
  // them, closes it, so the second press never approves what it did not show.
  const [panel, setPanel] = useState<
    | { kind: 'approve'; from: BulkOrigin; key: string; press: SecondPressState }
    | { kind: 'reject'; from: 'bar'; key: string }
    | null
  >(null)
  const barRef = useRef<HTMLDivElement>(null)
  const topRef = useRef<HTMLButtonElement>(null)
  const panelTitleId = useId()

  // Pending ops that meet two criteria: not high risk (bar the groups one
  // acknowledgment covers) AND the period covering them is open. We exclude
  // locked/closed periods from bulk because they will be rejected at commit
  // time anyway: silently letting the user "select all" and watching some
  // fail is a worse UX than excluding them up front.
  const eligible = ops.filter(isBulkSelectable)
  // The selection holds only bulk-eligible operations of the current view: a
  // tab, filter or refetch that hides one (approved elsewhere, its period
  // locked) drops it, so the bar and the bulk calls never carry it.
  const selection = useBulkSelection(eligible.map((op) => op.id))
  const selectedIds = selection.selectedIds

  const waiting = ops.filter((op) => op.status === 'pending')
  const excluded = waiting.length - eligible.length
  const duplicateSkips = waiting.filter(skipsDuplicateCheck).length

  // "Approve all of this type": find bulk-eligible ops with the same bulkActionKey
  function selectAllOfType(key: string) {
    selection.selectOnly(eligible.filter((op) => bulkActionKey(op) === key).map((op) => op.id))
  }

  // What approving everything does, from the proposals a bulk approval
  // takes (never from the selection); the quick "all of this type" links
  // show for a type with two or more.
  const breakdown = countByActionKey(eligible)
  const typeCounts = breakdown.filter(([, count]) => count >= 2)

  const spotCheckOpen = spotCheck && active && eligible.length > 0
  // The spot check's sample, from the same proposals.
  const spotSample = spotCheckOpen ? pickSpotCheck(eligible, (op) => complianceWarningOf(op) != null) : []

  // The proposals a bulk decision is about: the selection, from the bulk bar;
  // everything that can be approved together, from the top bar's approve-all.
  // The key is the set the open panel belongs to.
  const selectedOps = eligible.filter((op) => selectedIds.has(op.id))
  const opsFrom = (from: BulkOrigin) => (from === 'bar' ? selectedOps : eligible)
  const keyOf = (from: BulkOrigin) => bulkKeyOf(opsFrom(from))
  // A panel whose proposals changed under it closes (see panel). Reset in
  // render, so it is never shown for a moment over the new set.
  const livePanel = panel && panel.key === keyOf(panel.from) ? panel : null
  if (panel && !livePanel) setPanel(null)
  const armedFrom = livePanel?.kind === 'approve' && !committing ? livePanel.from : null
  const rejectOpen = livePanel?.kind === 'reject'

  /**
   * Approve a selection, request after request until every proposal has an
   * answer (lib/pending-operations/bulk-commit-run.ts). The route takes at
   * most 100 ids per request (crm#1488) and starts proposals only while its
   * time budget lasts, answering the rest 'not_started' for the next request.
   * A request whose answer never comes is looked up per proposal: done,
   * still running, or still waiting. What was left undone is listed per
   * operation with its reason.
   */
  async function commit(ids: string[], acknowledgedGroups: SharedAcknowledgmentGroup[]) {
    if (ids.length === 0) return
    setCommitting(true)
    setProgress({ done: 0, total: ids.length })
    const results = await runBulkCommit({
      ids,
      send: async (chunk) => {
        try {
          const res = await fetch('/api/pending-operations/bulk-commit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ids: chunk,
              ...(acknowledgedGroups.length > 0 ? { acknowledged_groups: acknowledgedGroups } : {}),
            }),
          })
          const json = await res.json().catch(() => ({}))
          // A run a company switch in another tab stopped: the tab guard
          // checks which company is active and raises its dialog.
          noteActiveCompanyChanged(json.data?.stopped ?? json.error?.code)
          if (res.ok) return { ok: true, results: (json.data?.results ?? []) as BulkCommitItemResult[] }
          // A 4xx (bar a timeout) turned the request away before any proposal started.
          const refused = res.status >= 400 && res.status < 500 && res.status !== 408
          return { ok: false, error: getErrorMessage(json, { statusCode: res.status }), refused }
        } catch {
          return { ok: false, error: t('bulk_request_failed'), refused: false }
        }
      },
      readStatuses: async (chunk) => {
        if (!companyId) return null
        const { data, error } = await createClient()
          .from('pending_operations')
          .select('id, status')
          .eq('company_id', companyId)
          .in('id', chunk)
        if (error || !data) return null
        return new Map(data.map((row) => [row.id as string, row.status as PendingOperation['status']]))
      },
      onProgress: (done, total) => setProgress({ done, total }),
    })

    const approved = new Set(ids)
    refreshChartAfter(allOps.filter((op) => approved.has(op.id)))

    const outcome = bulkOutcome({ results, ops: allOps, t, invoiceDraftsCtaUseful })
    onUndone(outcome.failures)
    const cta = outcome.cta
    const action =
      cta?.kind === 'invoice_drafts' ? (
        <ToastAction altText={t('bulk_invoice_drafts_cta')} onClick={() => router.push('/invoices?status=draft')}>
          {t('bulk_invoice_drafts_cta')}
        </ToastAction>
      ) : cta?.kind === 'review_one' ? (
        <ToastAction
          altText={t('review_one_by_one')}
          onClick={() => (options.reviewOne ? options.reviewOne(cta.id) : router.push(proposalReviewHref(cta.id)))}
        >
          {t('review_one_by_one')}
        </ToastAction>
      ) : null
    toast({ ...outcomeToast({ title: outcome.title, description: outcome.description }, outcome.warnings, locale), ...(action ? { action } : {}) })

    setRunFrom(null)
    selection.clear()
    // The spot check led here: the approval is given, back to the list.
    if (spotCheck) setSpotCheck(false)
    onSettled(results.filter((r) => r.status === 'committed').map((r) => r.id))
    setCommitting(false)
    setProgress(null)
  }

  /**
   * A press on a bulk Godkänn (the bar's, or the top bar's approve-all). The
   * first press arms the button in place and opens what the approval does
   * beside it; the second press on the same button, or Enter, approves
   * (second-press.ts: never on a double click, and held while it is read).
   */
  function press(from: BulkOrigin) {
    if (options.listed?.() === false) return
    const key = keyOf(from)
    const armed = livePanel?.kind === 'approve' && livePanel.from === from ? livePanel.press : SECOND_PRESS_IDLE
    const next = pressSecond(armed, Date.now(), SECOND_PRESS_HELD)
    if (!next.approve) {
      setPanel({ kind: 'approve', from, key, press: next.state })
      return
    }
    setPanel(null)
    const chosen = opsFrom(from)
    setRunFrom(from)
    // A selection is approved from the list: a spot check that still waits
    // for its read is let go, so it never opens over the running approval.
    if (from === 'bar') setSpotCheck(false)
    void commit(bulkCommitOrder(chosen), acknowledgedGroupsOf(chosen))
  }
  // Enter approves an armed bulk button wherever the focus is, bar on a
  // control (whose own Enter it is) or held down: a click does not leave the
  // focus on a button in every browser.
  const pressRef = useRef(press)
  useEffect(() => {
    pressRef.current = press
  })
  useEffect(() => {
    if (!armedFrom) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('button, a, input, textarea, select, summary, [role="button"], [contenteditable="true"]')) return
      event.preventDefault()
      pressRef.current(armedFrom)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [armedFrom])

  async function rejectSelected(feedback: RejectFeedback) {
    if (options.listed?.() === false) return
    setRejecting(true)
    rejectFailure.clear()
    try {
      // Same 100-id cap as bulk approval (crm#1488): send request-sized
      // chunks and add up their summaries.
      let summary: BulkRejectSummary | undefined
      for (const chunk of chunkIds(Array.from(selection.selectedIds))) {
        const res = await fetch('/api/pending-operations/bulk-reject', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: chunk, ...feedback }),
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(getErrorMessage(json, { statusCode: res.status }))
        const part = json.data?.summary as BulkRejectSummary | undefined
        if (part) {
          summary = {
            rejected: (summary?.rejected ?? 0) + part.rejected,
            skipped: (summary?.skipped ?? 0) + part.skipped,
            failed: (summary?.failed ?? 0) + part.failed,
          }
        }
      }
      toast(bulkRejectToast(summary, t))
      setPanel(null)
      selection.clear()
      onRejected()
    } catch (err) {
      rejectFailure.fail('bulk', `${t('reject_failed')}: ${err instanceof Error ? getErrorMessage(err) : tCommon('unknown_error')}`)
    }
    setRejecting(false)
  }

  return {
    eligible,
    selection,
    selectedOps,
    excluded,
    duplicateSkips,
    breakdown,
    typeCounts,
    committing,
    runFrom,
    armedFrom,
    rejectOpen,
    rejecting,
    rejectFailure: rejectFailure.failureFor('bulk'),
    spotCheckOpen,
    spotSample,
    barRef,
    topRef,
    panelTitleId,
    press,
    pressFromList: () => {
      if (eligible.length > SPOT_CHECK_SIZE) setSpotCheck(true)
      else press('top')
    },
    toggleReject: () => setPanel(rejectOpen ? null : { kind: 'reject', from: 'bar', key: keyOf('bar') }),
    closePanel: () => setPanel(null),
    selectAllOfType,
    rejectSelected,
    labelOf: (from, idle, count) => ({
      shown:
        committing && runFrom === from && progress
          ? t('bulk_progress', { done: progress.done, total: progress.total })
          : armedFrom === from
            ? t('approve_count_confirm', { count })
            : idle,
      reserve: t('approve_count_confirm', { count }),
    }),
  }
}
