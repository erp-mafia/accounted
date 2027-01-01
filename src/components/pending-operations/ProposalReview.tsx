'use client'

// The review of ONE proposal on its fixed template (Att göra V8, KIT rules
// D1 and D2): head, underlag, the proposal as typed fields and the verifikat
// it posts, one reason line, the history behind a disclosure, and the
// actions in a fixed footer. The parts are the same in the Rutin drawer and
// on the full page (/pending/[id]); only their arrangement differs. Nothing
// here approves or rejects: the page that owns the queue passes its handlers.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/count-tile'
import { Input } from '@/components/ui/input'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState } from '@/components/ui/empty-state'
import { HEM_HREF } from '@/lib/navigation/hem-address'
import { AttestFacts } from '@/components/supplier-invoices/attest/AttestFacts'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { PAGE_BOTTOM_BAR_PROPS } from '@/components/ui/fab-clearance'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { CheckIcon, ChevronRightIcon, DocumentTextIcon } from '@/components/icons'
import { cn, formatAmount, formatCurrency, formatDate, formatDateLong } from '@/lib/utils'
import { operationNumberOf } from '@/lib/pending-operations/operation-number'
import { foldReason } from '@/lib/pending-operations/reason-fold'
import { resolveWalkKey, walkKeyLegend, type WalkLegendAction } from '@/lib/pending-operations/review-walk-keys'
import { SECOND_PRESS_IDLE, SECOND_PRESS_WINDOW_MS, pressSecond, type SecondPressState } from '@/lib/pending-operations/second-press'
import { approvalLine } from '@/lib/pending-operations/approver'
import { HANDLED_ELSEWHERE_TEXT } from '@/lib/pending-operations/handled-elsewhere'
import { cannotBeUndone } from '@/lib/pending-operations/risk-tiers'
import type { StreakRule } from '@/lib/pending-operations/walk-streak'
import { useAttribution } from '@/lib/attribution/use-attribution'
import type { PendingOperation, PendingOperationRejectionCategory } from '@/types'
import { OperationPreview, useComplianceWarningText } from './OperationPreview'
import { ProposalDocument } from './ProposalDocument'
import { ProposalNumber, proposalNumberLabel } from './ProposalNumber'
import { bankRowDocumentRef, type ProposalDocumentRef } from './proposal-document'
import { Fact, FactList, MissingLabelsContext, MissingMark, PreviewDensityContext, ReviewTitleContext, STACKED_TEXT, factLabelText } from './preview-parts'
import {
  headlineAmount,
  missingFields,
  proposalFacts,
  reviewHistory,
  reviewReason,
  rowsUnderlagState,
  stagedPostingLines,
  underlagOf,
  underlagState,
  type HistoryEvent,
  type ReviewBankRow,
  type RowsUnderlagState,
  type StepPosition,
  type UnderlagState,
} from './review-model'
import { useRowsUnderlag } from './use-rows-underlag'
import { REJECTION_CATEGORIES, rejectionCategoryKey } from './vocabulary'
import { useProposalTitle } from './proposal-title'
import { useProposalInvoice } from './use-proposal-invoice'

const SECTION_TITLE_CLASS = 'text-[15px] font-medium text-strong'
const SLOT_LABEL_CLASS = 'mb-1 text-xs font-medium text-muted-foreground'

/* -------------------------------------------------------------------- head */

/** The headline number, where the proposal names an amount. Hedvig, as every headline number. */
export function ReviewAmount({ op, className }: { op: PendingOperation; className?: string }) {
  const amount = headlineAmount(op)
  if (!amount) return null
  return (
    <p className={cn('font-display text-2xl tabular-nums text-strong', className)} data-ph-mask="">
      {amount.currency ? formatCurrency(amount.value, amount.currency) : formatAmount(amount.value)}
    </p>
  )
}

/**
 * The one chip of what approving does, an exception only: "Kan inte ångras"
 * on a proposal that cannot be taken back (cannotBeUndone). Every other
 * proposal says what it does in its sentence, never in a risk word (convention 5).
 */
export function ReviewFinalChip({ op }: { op: PendingOperation }) {
  const t = useTranslations('pending')
  if (!cannotBeUndone(op.operation_type, op.risk_level)) return null
  return (
    <Badge variant="warning" className="shrink-0 font-normal">
      {t('badge_cannot_be_undone')}
    </Badge>
  )
}

/* ---------------------------------------------------------------- underlag */

/**
 * The underlag of the bank row a proposal names: the document pinned to the
 * row or matched to it from the inbox (GET /api/transactions/[id]/underlag,
 * the read the booking review uses). Tagged with the row it was read for, so
 * a slow answer for the previous proposal never shows under the next one.
 */
function useTransactionUnderlag(transactionId: string | null) {
  const [fetched, setFetched] = useState<{ id: string; document: ProposalDocumentRef | null; failed: boolean } | null>(null)
  useEffect(() => {
    if (!transactionId) return
    let cancelled = false
    fetch(`/api/transactions/${transactionId}/underlag`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((body: { data?: unknown }) => {
        if (!cancelled) setFetched({ id: transactionId, failed: false, document: bankRowDocumentRef(body.data) })
      })
      .catch(() => {
        if (!cancelled) setFetched({ id: transactionId, document: null, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [transactionId])
  const current = fetched?.id === transactionId ? fetched : null
  return { loading: transactionId != null && current == null, document: current?.document ?? null, failed: current?.failed ?? false }
}

/** A bank row as the review states it: when and what, one quiet line under it, the amount on the right. */
function BankRowLine({ row, className, children }: { row: ReviewBankRow | null; className?: string; children: ReactNode }) {
  return (
    <div className={cn('flex min-h-11 items-center gap-4 py-2 text-[13px]', className)}>
      <div className="min-w-0 flex-1">
        {row && (
          // data-ph-mask: the bank's text names a counterparty.
          <p className="break-words text-strong" data-ph-mask="">
            {[row.date ? formatDate(row.date) : null, row.text].filter(Boolean).join(' · ')}
          </p>
        )}
        {children}
      </div>
      {row && row.amount !== null && (
        <span className="shrink-0 tabular-nums text-strong" data-ph-mask="">
          {formatCurrency(row.amount, row.currency)}
        </span>
      )}
    </div>
  )
}

/**
 * The files on the bank rows of a samlingsverifikat: one line per row that
 * has one, the row as the review states a bank row and its file under it,
 * opened in a new tab as each row of a bulk link proposal is. A row without
 * a file is not listed. Under the list: how many rows could not be read, and
 * the way to the rows past the first read. Empty only after the reviewer
 * asked for the rest and no row had a file: it then says so.
 */
export function ReviewRowFiles({
  rows,
  onReadRest,
}: {
  rows: Extract<RowsUnderlagState, { kind: 'list' }>
  onReadRest: () => void
}) {
  const t = useTranslations('pending')
  const tViewer = useTranslations('document_viewer')
  const headingRef = useRef<HTMLHeadingElement>(null)
  const askedForRest = useRef(false)
  const allRead = rows.read >= rows.total
  // The button that asked for the rest is gone once the rest has landed. The
  // focus it held goes to the heading of the list it filled, never to
  // nothing: on the full page a key pressed with the focus on nothing acts on
  // the whole proposal, and a screen reader would start over from the top.
  useEffect(() => {
    if (!allRead || !askedForRest.current) return
    askedForRest.current = false
    const active = document.activeElement
    if (!active || active === document.body) headingRef.current?.focus({ preventScroll: true })
  }, [allRead])
  return (
    <div>
      <h3 ref={headingRef} tabIndex={-1} className={cn(SLOT_LABEL_CLASS, 'outline-none')}>
        {t('preview_link_document_heading')}
      </h3>
      {rows.files.length > 0 && (
        <ul className="border-t-hairline">
          {rows.files.map((file) => (
            <li key={file.transactionId} className="relative border-b-hairline">
              <BankRowLine row={file.bankRow}>
                {/* On a touch screen the whole row opens the file: the link alone is a 16px target. */}
                <a
                  href={`/api/documents/${file.document.documentId}/inline`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    QUIET_LINK_CLASS,
                    'break-words rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:after:absolute pointer-coarse:after:inset-0',
                  )}
                  data-ph-mask=""
                >
                  {file.document.fileName ?? t('link_preview_file')}
                  <span className="sr-only">, {tViewer('open_in_new_tab')}</span>
                </a>
              </BankRowLine>
            </li>
          ))}
        </ul>
      )}
      {rows.failed > 0 && <p className="py-2 text-[13px] text-muted-foreground">{t('review_rows_underlag_failed', { count: rows.failed })}</p>}
      {allRead && rows.files.length === 0 && rows.failed === 0 && (
        <p className="py-2 text-[13px] text-muted-foreground">{t('review_no_underlag')}</p>
      )}
      {rows.read < rows.total && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
          <p className="min-w-0 flex-1 basis-48 text-[13px] text-muted-foreground">
            {t('review_rows_underlag_read', { read: rows.read, total: rows.total })}
          </p>
          <Button
            variant="outline"
            loading={rows.reading}
            onClick={() => {
              askedForRest.current = true
              onReadRest()
            }}
          >
            {t('review_rows_underlag_rest')}
          </Button>
        </div>
      )}
    </div>
  )
}

const NO_ROWS: readonly string[] = []

/**
 * The underlag slot: the real file shown as the file (the proposal's own, or
 * the one on the bank row it names), the bank row the proposal acts on, the
 * files on the rows of a batch, or the plain state that there is none.
 * Renders nothing for a proposal with no underlag to speak of (a new
 * customer).
 */
export function ReviewUnderlag({
  op,
  viewerClassName,
  slot = false,
}: {
  op: PendingOperation
  viewerClassName: string
  /** The full-page template: the slot keeps its place for a proposal with no underlag, and says so. */
  slot?: boolean
}) {
  const t = useTranslations('pending')
  const tHem = useTranslations('hem')
  const underlag = underlagOf(op)
  const ofRow = useTransactionUnderlag(underlag?.transactionId ?? null)
  const state: UnderlagState = underlag ? underlagState(underlag, ofRow, slot) : { kind: 'none' }
  const rowIds = underlag?.rowIds ?? NO_ROWS
  const ofRows = useRowsUnderlag(rowIds)
  const rows = rowsUnderlagState(rowIds, ofRows, slot)
  const bankRow = underlag?.bankRow ?? null
  const heading = <h3 className={SLOT_LABEL_CLASS}>{t('preview_link_document_heading')}</h3>
  if (state.kind === 'none' && !bankRow && rows.kind === 'none') {
    if (!slot) return null
    return (
      <section className="min-w-0" aria-label={t('preview_link_document_heading')}>
        {heading}
        <p className="border-y-hairline py-2 text-[13px] text-muted-foreground">{t('review_no_underlag')}</p>
      </section>
    )
  }
  return (
    <section className="min-w-0 space-y-3" aria-label={t('preview_link_document_heading')}>
      {/* The heading only ever heads a state. The file's own header names the
          file, and over a bank row alone it read as an underlag that had
          failed to show (crm#1977). */}
      {state.kind === 'document' && <ProposalDocument docRef={state.document} detail viewerClassName={viewerClassName} />}
      {state.kind === 'loading' && (
        // The heading waits with the skeleton: a read that answers in time
        // shows neither.
        <LateReveal>
          {heading}
          <Skeleton className={cn('w-full rounded-lg', slot ? viewerClassName : 'h-36')} />
        </LateReveal>
      )}
      {state.kind === 'failed' && (
        <div>
          {heading}
          <p className="text-[13px] text-muted-foreground">{tHem('step_underlag_failed')}</p>
        </div>
      )}
      {state.kind === 'missing' && (
        <div>
          {heading}
          <div className="flex min-h-36 flex-col items-center justify-center gap-2 rounded-lg bg-muted px-4 py-6 text-center">
            <DocumentTextIcon className="h-5 w-5 text-muted-foreground" aria-hidden />
            <p className="text-[13px] text-strong">{tHem('why_upload')}</p>
          </div>
        </div>
      )}
      {bankRow && (
        <BankRowLine row={bankRow} className="border-y-hairline">
          <p className="text-xs text-muted-foreground">{t('review_bank_row')}</p>
        </BankRowLine>
      )}
      {rows.kind === 'loading' && (
        // As for one row: the heading waits with the skeleton it heads. One
        // row high: most batches have no file, and the slot then says so in a line.
        <LateReveal>
          {heading}
          <Skeleton className="h-12 w-full rounded-sm" />
        </LateReveal>
      )}
      {rows.kind === 'list' && <ReviewRowFiles rows={rows} onReadRest={ofRows.readRest} />}
    </section>
  )
}

/* ---------------------------------------------------------------- proposal */

/** Closed until asked for: a quiet line that opens what is under it. */
function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-7 items-center gap-1 rounded-md text-xs text-muted-foreground transition-colors duration-150 hover:text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:min-h-10"
      >
        {label}
        <ChevronRightIcon className={cn('h-3 w-3 transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {open && children}
    </div>
  )
}

/**
 * What approving the proposal does. A supplier invoice it registers is shown
 * as everywhere an invoice is attested (AttestFacts): the account and why,
 * the day it books on, when it is due; the proposal as staged is behind
 * "Visa detaljer". Every other proposal is shown as staged.
 */
export function ReviewProposal({ op }: { op: PendingOperation }) {
  const t = useTranslations('pending')
  const { registers, loading } = useProposalInvoice(op)
  if (loading) return <Skeleton className="h-28 w-full" />
  if (!registers) return <StagedProposal op={op} />
  return (
    <section className="min-w-0 space-y-3" aria-label={t('review_proposal_heading')}>
      <AttestFacts className="border-t-0" facts={registers.facts} due={registers.due} booksOn={registers.books_on} />
      <Disclosure label={t('review_details_show')}>
        <div className="pt-3">
          <StagedProposal op={op} />
        </div>
      </Disclosure>
    </section>
  )
}

/**
 * "Det här bokförs" for a proposal that posts a verifikat, "Förslaget" for
 * the rest: the preview's typed fields and voucher lines exactly as staged,
 * then what is missing, the audit note and the one reason line.
 */
function StagedProposal({ op }: { op: PendingOperation }) {
  const t = useTranslations('pending')
  const proposalTitle = useProposalTitle()
  const posts = stagedPostingLines(op.preview_data).length > 0
  const { reason, note } = reviewReason(op)
  const missing = missingFields(op).map((label) => factLabelText(label, t))
  // A missing field is marked where the preview states it; one the preview
  // has no row for (a verifikat without lines has no Konto) gets a row.
  const stated = new Set((proposalFacts(op.operation_type, op.preview_data) ?? []).flat().map((fact) => factLabelText(fact.label, t)))
  const unstated = missing.filter((label) => !stated.has(label))
  return (
    <section className="@container min-w-0" aria-label={t(posts ? 'review_posts_heading' : 'review_proposal_heading')}>
      <h3 className={SECTION_TITLE_CLASS}>{t(posts ? 'review_posts_heading' : 'review_proposal_heading')}</h3>
      <div className="mt-2">
        <MissingLabelsContext.Provider value={new Set(missing)}>
          <ReviewTitleContext.Provider value={proposalTitle(op)}>
            <OperationPreview op={op} detail template />
          </ReviewTitleContext.Provider>
        </MissingLabelsContext.Provider>
      </div>
      <PreviewDensityContext.Provider value="template">
        {(unstated.length > 0 || note || reason) && (
          // Under a verifikat the rows stand apart from its Summa; under
          // fields they continue the same list.
          <FactList className={posts ? 'mt-3' : 'border-t-0'}>
            {unstated.map((label) => (
              <Fact key={label} label={label}>
                <MissingMark />
              </Fact>
            ))}
            {/* The agent's audit-trail note (the `notes` tool input). */}
            {note && (
              <Fact label={t('note_label')} textLength={note.length}>
                <span className="whitespace-pre-wrap">{note}</span>
              </Fact>
            )}
            {/* One reason line, in the stager's own words: free text, may name people. */}
            {reason && (
              <Fact label={t('review_why')} textLength={reason.length}>
                <ReviewReasonText key={op.id} reason={reason} />
              </Fact>
            )}
          </FactList>
        )}
      </PreviewDensityContext.Provider>
    </section>
  )
}

/**
 * The stager's reason. A short one, or one of a single sentence, is shown
 * whole; a longer one keeps its first sentence in view and folds the rest
 * behind a quiet disclosure, closed until asked for (lib/pending-operations/
 * reason-fold.ts), so the proposal reads at a glance.
 */
function ReviewReasonText({ reason }: { reason: string }) {
  const t = useTranslations('pending')
  const [open, setOpen] = useState(false)
  const { first, rest } = foldReason(reason, STACKED_TEXT)
  if (!rest) return <span className="whitespace-pre-wrap">{first}</span>
  return (
    <>
      <span className="whitespace-pre-wrap">{first}</span>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="mt-0.5 flex min-h-7 w-fit items-center gap-1 rounded-md text-xs text-muted-foreground transition-colors duration-150 hover:text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:min-h-10"
      >
        {t('review_why_more')}
        <ChevronRightIcon className={cn('h-3 w-3 transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {open && <span className="block whitespace-pre-wrap">{rest}</span>}
    </>
  )
}

/** The staged warning as the review's one attention line. */
export function ReviewAttention({ op }: { op: PendingOperation }) {
  const warningText = useComplianceWarningText()
  const { attention } = reviewReason(op)
  if (!attention) return null
  return <AttnLine className="break-words">{warningText(attention)}</AttnLine>
}

/* ----------------------------------------------------------------- history */

/**
 * Who did what, closed until asked for: when the proposal was staged and by
 * whom, the instructions the agent retrieved, and how it was resolved and by
 * whom.
 * `origin` is the page's attribution line ("Föreslaget av Claude åt Jonas
 * Ek"), `retrieved` its instruction names; `trailing` a quiet link that
 * belongs with the trail (the conversation the proposal came from).
 */
export function ReviewHistory({
  op,
  origin,
  retrieved,
  trailing,
}: {
  op: PendingOperation
  origin: string | null
  retrieved: string | null
  trailing?: ReactNode
}) {
  const t = useTranslations('pending')
  const locale = useLocale()
  const { words, personName } = useAttribution()
  const events = reviewHistory(op)
  const when = (at: string | null) => (at ? formatDateLong(at, locale) : null)
  // Who approved: the person, or the agent and the person it acted for,
  // never the person alone for an agent's approval (approver.ts).
  const approved = (by: Extract<HistoryEvent, { kind: 'approved' }>['by']): string => {
    const approval = approvalLine(by, personName, words)
    switch (approval.key) {
      case 'approved':
        return t('badge_approved')
      case 'approved_by_rule':
        return t('review_history_approved_by_rule')
      case 'approved_by':
        return t('review_history_approved_by', { who: approval.who })
      case 'approved_in_view':
        return t('review_history_approved_in_view', { who: approval.who, client: approval.client })
    }
  }
  const line = (event: HistoryEvent): { text: string; sub: string | null } | null => {
    switch (event.kind) {
      case 'staged':
        return { text: origin ?? t('review_history_staged'), sub: when(event.at) }
      case 'instructions':
        return retrieved ? { text: t('skills_retrieved', { skills: retrieved }), sub: null } : null
      case 'approved':
        return { text: approved(event.by), sub: when(event.at) }
      case 'rejected':
        return {
          text: [
            t('badge_rejected'),
            event.category ? t(rejectionCategoryKey(event.category)) : null,
          ]
            .filter(Boolean)
            .join(': '),
          sub: [when(event.at), event.reason ? `"${event.reason}"` : null].filter(Boolean).join(' · ') || null,
        }
      case 'expired':
        return { text: t('badge_auto_expired'), sub: when(event.at) }
      case 'handled_elsewhere':
        return {
          text: t(HANDLED_ELSEWHERE_TEXT[event.reason].badge),
          sub: when(event.at),
        }
      case 'closed_by_refusal':
        return { text: t('closed_by_refusal_detail', { reason: event.reason }), sub: when(event.at) }
      case 'failed_partial':
        return { text: t('badge_failed_partial'), sub: when(event.at) }
      case 'unknown':
        return { text: t('badge_unknown'), sub: when(event.at) }
    }
  }
  const rows = events.map(line).filter((row): row is { text: string; sub: string | null } => row !== null)
  return (
    <Disclosure label={t('review_history_show')}>
      <div className="mt-1 border-t-hairline text-[13px]">
        {rows.map((row, index) => (
          <div key={index} className="border-b-hairline py-2" data-ph-mask="">
            <p className="break-words">{row.text}</p>
            {row.sub && <p className="break-words text-xs text-muted-foreground">{row.sub}</p>}
          </div>
        ))}
        {trailing && <div className="py-2">{trailing}</div>}
      </div>
    </Disclosure>
  )
}

/* ----------------------------------------------------------------- actions */

export interface ReviewPrimary {
  label: string
  onClick: () => void
  disabled?: boolean
  /** Why it is disabled (a locked period), as the button's hover text. */
  title?: string
  /**
   * A longer label the button changes to. The button keeps its width from the
   * start, so neither button moves under the pointer when the label changes.
   */
  reserveLabel?: string
}

/**
 * What the actions say before they are pressed: the consequence sentence the
 * approval consents to, or, when a required field is missing, which one. The
 * primary is then disabled; nothing else about approving changes.
 */
export function useReviewGate(op: PendingOperation | null, consequence: string) {
  const t = useTranslations('pending')
  const missing = op ? missingFields(op) : []
  const note =
    missing.length > 0
      ? t('review_missing_named', { fields: missing.map((label) => factLabelText(label, t)).join(', ') })
      : consequence
  return { blocked: missing.length > 0, note }
}

/** What a person says when they reject a proposal: a reason, and a note when they write one. */
export type RejectFeedback = { rejection_category: PendingOperationRejectionCategory; rejection_reason?: string }

/** The reasons a person picks from, in the order the chips and the number keys follow. */
const REJECT_CATEGORIES = REJECTION_CATEGORIES

/**
 * The second press of a proposal that cannot be undone
 * (lib/pending-operations/second-press.ts), kept per proposal: it starts over
 * when another proposal is on screen and lapses by itself. `press` arms the
 * button or, on the second press, calls the approval.
 */
export function useSecondPress(resetKey: string | null) {
  const [press, setPress] = useState<{ key: string | null; state: SecondPressState }>({ key: resetKey, state: SECOND_PRESS_IDLE })
  // The state a key press reads: a held key can press twice before a render.
  const latest = useRef(press)
  useEffect(() => {
    latest.current = press
  })
  const armedAt = press.key === resetKey ? press.state.armedAt : null
  useEffect(() => {
    if (armedAt === null) return
    const timer = setTimeout(() => setPress({ key: resetKey, state: SECOND_PRESS_IDLE }), SECOND_PRESS_WINDOW_MS)
    return () => clearTimeout(timer)
  }, [armedAt, resetKey])
  const onPress = useCallback(
    (approve: () => void) => {
      const current = latest.current.key === resetKey ? latest.current.state : SECOND_PRESS_IDLE
      const next = pressSecond(current, Date.now())
      const value = { key: resetKey, state: next.state }
      latest.current = value
      setPress(value)
      if (next.approve) approve()
    },
    [resetKey],
  )
  return { armed: armedAt !== null, press: onPress }
}

/**
 * The primary of a proposal that cannot be taken back (cannotBeUndone), behind
 * the second press: the first press arms it and it names what it cannot undo;
 * the second press approves. Any other proposal's primary, a booking included,
 * is returned as it is: one press.
 */
export function useIrreversiblePrimary(op: PendingOperation | null, primary: ReviewPrimary | null) {
  const t = useTranslations('pending')
  const { armed, press } = useSecondPress(op?.id ?? null)
  if (!op || !primary || !cannotBeUndone(op.operation_type, op.risk_level)) return { primary, armed: false }
  return {
    armed,
    primary: {
      ...primary,
      label: armed ? t('approve_irreversible') : primary.label,
      reserveLabel: t('approve_irreversible'),
      onClick: () => press(primary.onClick),
    },
  }
}

/** Avvisa and the one filled primary, in that order. An armed primary is the red one: what it does cannot be undone. */
export function ReviewActionButtons({
  primary,
  blocked,
  onReject,
  rejectDisabled,
  armed = false,
  primaryShortcut,
  rejectShortcut,
}: {
  primary: ReviewPrimary
  blocked: boolean
  onReject: () => void
  rejectDisabled?: boolean
  /** The first press of a proposal that cannot be undone has been made (useIrreversiblePrimary). */
  armed?: boolean
  /** The key that presses the primary on the full-page walk, announced to assistive technology. */
  primaryShortcut?: string
  /** The key that opens the reasons on the full-page walk, announced the same way. */
  rejectShortcut?: string
}) {
  const t = useTranslations('pending')
  // A read-only member reads the proposal and walks the queue; both verdicts are locked.
  const { canWrite, lockedTitle } = useViewerLock()
  return (
    <>
      <Button
        variant="ghost"
        onClick={onReject}
        disabled={!canWrite || rejectDisabled}
        title={lockedTitle}
        aria-keyshortcuts={rejectShortcut}
      >
        {t('reject')}
      </Button>
      <Button
        variant={armed ? 'destructive' : 'default'}
        onClick={primary.onClick}
        disabled={!canWrite || primary.disabled || blocked}
        title={lockedTitle ?? primary.title}
        aria-keyshortcuts={primaryShortcut}
      >
        {primary.reserveLabel ? (
          // Both labels in one cell: the button is as wide as the longer one.
          <span className="grid justify-items-center">
            <span className="col-start-1 row-start-1">{primary.label}</span>
            <span aria-hidden className="invisible col-start-1 row-start-1">
              {primary.reserveLabel}
            </span>
          </span>
        ) : (
          primary.label
        )}
      </Button>
    </>
  )
}

/**
 * The reasons to reject, in the footer where Avvisa was pressed: one press on
 * a reason rejects with it, and the note goes with it when one is written.
 * Opened from the e key it starts on the wrong account, with the note open for
 * what it should be; Enter in the note sends that reason. With `keyboard`, the
 * number keys pick a reason and Esc closes the reasons (before the walk's own
 * keys see them).
 */
export function ReviewRejectChips({
  preset,
  busy,
  keyboard = false,
  onReject,
  onCancel,
}: {
  preset: PendingOperationRejectionCategory | null
  busy: boolean
  keyboard?: boolean
  onReject: (feedback: RejectFeedback) => void
  onCancel: () => void
}) {
  const t = useTranslations('pending')
  const tCommon = useTranslations('common')
  const [noteOpen, setNoteOpen] = useState(preset !== null)
  const [note, setNote] = useState('')
  const send = useCallback(
    (category: PendingOperationRejectionCategory) => {
      if (busy) return
      const reason = note.trim()
      onReject({ rejection_category: category, ...(reason ? { rejection_reason: reason } : {}) })
    },
    [busy, note, onReject],
  )
  const keys = useRef({ send, onCancel })
  useEffect(() => {
    keys.current = { send, onCancel }
  })
  useEffect(() => {
    if (!keyboard) return
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const typing = target != null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        keys.current.onCancel()
        return
      }
      if (typing) return
      const index = Number(event.key) - 1
      if (Number.isInteger(index) && index >= 0 && index < REJECT_CATEGORIES.length) {
        event.preventDefault()
        keys.current.send(REJECT_CATEGORIES[index])
      }
    }
    // Capture: the reasons answer the keys before the walk does.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [keyboard])

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs text-muted-foreground">{t('reject_why')}</span>
        {REJECT_CATEGORIES.map((category, index) => (
          <Button
            key={category}
            variant="outline"
            disabled={busy}
            aria-keyshortcuts={keyboard ? String(index + 1) : undefined}
            className={cn(category === preset && 'bg-secondary text-strong')}
            onClick={() => send(category)}
          >
            {keyboard && <Kbd className="hidden md:pointer-fine:inline-flex">{index + 1}</Kbd>}
            {t(rejectionCategoryKey(category))}
          </Button>
        ))}
        <Button variant="link" onClick={() => setNoteOpen((open) => !open)} aria-expanded={noteOpen}>
          {t('reject_add_note')}
        </Button>
      </div>
      {noteOpen && (
        <Input
          autoFocus
          value={note}
          maxLength={2000}
          aria-label={t('reject_note_label')}
          placeholder={t('reject_note_placeholder')}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            send(preset ?? 'other')
          }}
        />
      )}
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t('reject_note_help')}</p>
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {tCommon('cancel')}
        </Button>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ drawer */

/**
 * Whether the drawer sets the proposal's underlag beside it: the
 * proposal rests on one (a file, the bank row it acts on, the rows of a
 * batch). The page that holds the drawer widens it for these
 * (REVIEW_DRAWER_WIDE_CLASS), and the body lays them out as the full page
 * does once it is wide enough.
 */
export function drawerSetsUnderlagBeside(op: PendingOperation): boolean {
  return underlagOf(op) !== null
}

/** The drawer's width: 640px, wide enough for the underlag beside the proposal where it has one. */
export const REVIEW_DRAWER_CLASS = 'w-[640px]'
export const REVIEW_DRAWER_WIDE_CLASS = 'w-[1120px]'

/**
 * The template inside the Rutin drawer. A proposal that rests on an underlag
 * has it in a fixed column beside the proposal, on the left and sticky while
 * the proposal scrolls, as on the full page; the slot then keeps its place
 * and says when there is none. Where the drawer is narrow (a phone), and for
 * a proposal with no underlag, one column: the proposal comes before the
 * underlag (the file is tall, and what posts must be read without scrolling
 * past it).
 */
export function ProposalReviewDrawerBody({
  op,
  origin,
  retrieved,
  banner,
  outcome,
  historyTrailing,
  answers,
}: {
  op: PendingOperation
  origin: string | null
  retrieved: string | null
  /** The proposal is answered in a view of its own (an invoice's attest), which stands in place of the template. */
  answers?: ReactNode
  /** The period-lock notice, above everything. */
  banner?: ReactNode
  /** How a resolved proposal ended (rejected why, signing step, expired), in the page's own words. */
  outcome?: ReactNode
  historyTrailing?: ReactNode
}) {
  const amount = headlineAmount(op)
  const history = <ReviewHistory op={op} origin={origin} retrieved={retrieved} trailing={historyTrailing} />
  return (
    <div className="@container space-y-5">
      {banner}
      {!answers && (amount || cannotBeUndone(op.operation_type, op.risk_level)) && (
        <div className="flex items-center gap-3">
          <ReviewAmount op={op} className="min-w-0 flex-1" />
          <ReviewFinalChip op={op} />
        </div>
      )}
      <ReviewAttention op={op} />
      {answers ? (
        <>
          {answers}
          {history}
        </>
      ) : drawerSetsUnderlagBeside(op) ? (
        <div className={WALK_COLUMNS_CLASS}>
          <div className="order-last min-w-0 @[700px]:sticky @[700px]:top-0 @[700px]:order-none">
            <ReviewUnderlag op={op} viewerClassName="h-[56vh] @[700px]:h-[min(62vh,640px)]" slot />
          </div>
          <div className="min-w-0 space-y-5">
            <ReviewProposal op={op} />
            {outcome}
            {history}
          </div>
        </div>
      ) : (
        <>
          <ReviewProposal op={op} />
          <ReviewUnderlag op={op} viewerClassName="h-[56vh]" />
          {outcome}
          {history}
        </>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------- page */

export interface ReviewQueueGroup {
  key: string
  /** The run's band: who staged it and which day. */
  label: string
  ops: PendingOperation[]
}

/** Skeleton of the step, in its real columns (convention 17). */
export function ReviewWalkLoading() {
  return (
    <LateReveal>
      <div className={WALK_GRID_CLASS}>
        <div className="hidden space-y-2 lg:block">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-[22px] w-full rounded-sm" />
          ))}
        </div>
        <div className="flex min-w-0 flex-col gap-5 max-md:pb-52 md:min-h-[calc(100dvh-7.25rem)]">
          <div>
            <div className="flex items-start gap-6 md:min-h-[4.75rem]">
              <div className="flex-1 space-y-2">
                <Skeleton className="h-7 w-2/3 rounded-sm" />
                <Skeleton className="h-4 w-1/3 rounded-sm" />
              </div>
              <Skeleton className="h-8 w-32 rounded-sm" />
            </div>
            {/* The head's muted line. */}
            <div className="mt-1 hidden md:block md:h-5" />
          </div>
          <div className="@container">
            <div className={WALK_COLUMNS_CLASS}>
              <Skeleton className="order-last h-64 w-full rounded-lg @[700px]:order-none" />
              <div className="space-y-2">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-9 w-full rounded-sm" />
                ))}
              </div>
            </div>
          </div>
          {/* The step's bar, so the assistant button does not move when it mounts. */}
          <div
            {...PAGE_BOTTOM_BAR_PROPS}
            className="z-10 mt-auto flex items-center gap-2 border-t-hairline bg-background py-3 max-md:fixed max-md:inset-x-0 max-md:bottom-[var(--bottom-nav-h)] max-md:px-4 md:sticky md:bottom-0 md:-mb-8"
          >
            <Skeleton className="h-7 w-40 rounded-md" />
            <Skeleton className="ml-auto h-7 w-40 rounded-md" />
          </div>
        </div>
      </div>
    </LateReveal>
  )
}

const WALK_GRID_CLASS = 'grid grid-cols-[minmax(0,1fr)] gap-x-8 lg:grid-cols-[200px_minmax(0,1fr)]'
// The two slots of the step, in the same place for every proposal: the
// underlag on the left, what is proposed on the right, once the step is wide
// enough for both (its own width, not the window's). Narrower, the proposal
// comes first and the file after it.
export const WALK_COLUMNS_CLASS =
  'grid grid-cols-[minmax(0,1fr)] items-start gap-6 @[700px]:grid-cols-[minmax(280px,5fr)_minmax(400px,6fr)] @[700px]:gap-x-8'

/** The words of the key legend, by what the keys do. */
const LEGEND_LABEL_KEYS: Record<WalkLegendAction, string> = {
  browse: 'review_keys_browse',
  approve: 'review_keys_approve',
  wrong_account: 'review_keys_wrong_account',
  reject: 'review_keys_reject',
}

/**
 * The queue's name for a proposal: the staged title without its leading type
 * ("Kategorisera: "), which the step's own head states. In a 200px column
 * the type alone filled the line and the counterparty was cut.
 */
function queueName(title: string): string {
  const cut = title.indexOf(': ')
  return cut > 0 && cut <= 30 && cut + 2 < title.length ? title.slice(cut + 2) : title
}

/**
 * The full-page review, laid out as the guided step in Att göra (GuidedSteps
 * in components/dashboard/att-gora-views.tsx): the queue of proposals per run
 * in a left column, the proposal on the template, and the step's bar fixed to
 * the bottom of the panel (above the bottom nav on a phone) with the
 * progress, Föregående, Hoppa över, "Ser fel ut" and the one primary.
 *
 * Keys (lib/pending-operations/review-walk-keys.ts): j or the right arrow
 * steps on, k or the left arrow steps back, Enter presses the primary (never
 * while a button, a link or a field has the focus, or a dialog is open), e
 * opens the reasons with the account as the reason, x opens them plain, Esc
 * leaves for the list (or closes the reasons). The reasons open in the bar
 * itself, and a proposal that cannot be undone approves on a second press of
 * the same primary. One muted line under the head names the keys that work,
 * on a desktop with a fine pointer only.
 */
export function ReviewWalk({
  groups,
  op,
  position,
  kicker,
  origin,
  retrieved,
  banner,
  historyTrailing,
  note,
  blocked,
  primary,
  onReject,
  rejectDisabled,
  onStep,
  remaining,
  gone,
  failure = null,
  queueMarks,
  streak = null,
  answers,
}: {
  groups: ReviewQueueGroup[]
  /** The proposal on screen; null once the walk is through, or when the linked one is no longer waiting. */
  op: PendingOperation | null
  position: StepPosition
  /** Type, who proposed it for whom, and when. */
  kicker: string
  origin: string | null
  retrieved: string | null
  banner?: ReactNode
  historyTrailing?: ReactNode
  /** The consequence sentence, or what is missing. */
  note: string
  blocked: boolean
  /** The one filled button; null when the proposal is answered in a view of its own (`answers`). */
  primary: ReviewPrimary | null
  /** Rejects the proposal on screen with the reason picked in the bar. */
  onReject: (feedback: RejectFeedback) => void
  rejectDisabled?: boolean
  onStep: (id: string | null) => void
  /** Proposals still waiting in Rutin. */
  remaining: number
  /** The linked proposal is not waiting any more (approved or rejected elsewhere). */
  gone: boolean
  /**
   * The last approval of the proposal on screen did not go through: the
   * server's sentence (and where to fix it) takes the consequence sentence's
   * place in the bar. The proposal still waits; the primary sends it again.
   */
  failure?: { message: string; action?: ReactNode } | null
  /** Proposals in the queue whose last approval did not go through, and the word that says how (refused, not sent). */
  queueMarks?: ReadonlyMap<string, string>
  /**
   * The run of approvals without a change the counterparty on screen has
   * (lib/pending-operations/walk-streak.ts), and its rule once one was
   * found: a press lets it book on its own where that is offered, else the
   * way to it.
   */
  streak?: {
    name: string
    count: number
    rule: { href: string; state: StreakRule['state'] } | null
    onLetRuleBook: () => void
  } | null
  /** The view the proposal is answered in, in place of the columns and the bar's two buttons: the attest of an invoice. */
  answers?: ReactNode
}) {
  const t = useTranslations('pending')
  const tHem = useTranslations('hem')
  const proposalTitle = useProposalTitle()
  const router = useRouter()
  const { canWrite } = useViewerLock()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const currentRef = useRef<HTMLButtonElement>(null)
  const shownId = useRef<string | null>(null)

  // The reasons, open in the bar for the proposal on screen (the e key opens
  // them on the wrong account). Another proposal on screen closes them.
  const [rejecting, setRejecting] = useState<{ opId: string; preset: PendingOperationRejectionCategory | null } | null>(null)
  const rejectOpen = rejecting !== null && rejecting.opId === op?.id
  const openReasons = (preset: PendingOperationRejectionCategory | null) => {
    if (op) setRejecting((open) => (open && open.opId === op.id && preset === null ? null : { opId: op.id, preset }))
  }

  // A proposal that cannot be undone approves on the second press.
  const gated = useIrreversiblePrimary(op, primary)
  const shownPrimary = gated.primary

  // The proposal states the verifikat it posts, so its account can be what is wrong.
  const books = op != null && stagedPostingLines(op.preview_data).length > 0
  const wrongAccount = books ? () => openReasons('wrong_category') : undefined
  const onRejectKey = () => openReasons(null)

  // What the keys act on, as it is when the key is pressed.
  const keyState = useRef({ position, primary: shownPrimary, blocked: blocked || rejectOpen, canWrite, onStep, onReject: onRejectKey, rejectDisabled, wrongAccount, answerable: op != null && !answers })
  useEffect(() => {
    keyState.current = { position, primary: shownPrimary, blocked: blocked || rejectOpen, canWrite, onStep, onReject: onRejectKey, rejectDisabled, wrongAccount, answerable: op != null && !answers }
  })
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      const state = keyState.current
      const action = resolveWalkKey(event, {
        // An overlay (the reject dialog, a confirmation, a menu) owns the keys while it is open.
        overlayOpen: document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') != null,
        typing: target != null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)),
        // Enter on a button, a link or the file is that control's own.
        onControl: target?.closest('button, a, summary, iframe, object, embed, [role="button"]') != null,
        hasNext: state.position.next !== null,
        hasPrevious: state.position.previous !== null,
        canApprove: state.primary != null && !state.primary.disabled && !state.blocked && state.canWrite,
        canReject: state.answerable && state.canWrite && !state.rejectDisabled,
        books: state.wrongAccount != null,
      })
      if (action === null) return
      if (action === 'leave') {
        router.push('/pending')
        return
      }
      event.preventDefault()
      if (action === 'next') state.onStep(state.position.next)
      else if (action === 'previous') state.onStep(state.position.previous)
      else if (action === 'approve') state.primary?.onClick()
      else if (action === 'wrong_account') state.wrongAccount?.()
      else state.onReject()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [router])

  // A new proposal on screen (stepped to, or the one before it was approved):
  // it starts at its top, the queue shows where it is, and the focus is never
  // left on nothing, so the next key goes to this proposal.
  const opId = op?.id ?? null
  useEffect(() => {
    if (!opId) return
    const first = shownId.current === null
    shownId.current = opId
    currentRef.current?.scrollIntoView({ block: 'nearest' })
    if (!first) titleRef.current?.closest('main')?.scrollTo({ top: 0 })
    if (!document.activeElement || document.activeElement === document.body) titleRef.current?.focus({ preventScroll: true })
  }, [opId])

  if (!op || (!primary && !answers)) {
    return gone ? (
      <EmptyState title={t('already_resolved')} actionLabel={t('review_back')} actionHref="/pending" />
    ) : (
      <EmptyState
        tone="done"
        icon={CheckIcon}
        title={remaining === 0 ? t('empty_pending_title') : t('review_done_title')}
        description={remaining === 0 ? undefined : t('review_done_body', { count: remaining })}
        // Through the last one: on to Hem, which says what is next, not to the empty queue.
        actionLabel={remaining === 0 ? tHem('back_home') : t('review_back')}
        actionHref={remaining === 0 ? HEM_HREF : '/pending'}
      />
    )
  }

  const attention = reviewReason(op).attention
  // The place in this walk ("3 av 12") moves as proposals are approved; the
  // proposal's own number does not. Both are said, each as what it is.
  const number = operationNumberOf(op)
  const legend = walkKeyLegend({ several: position.count > 1, canWrite: canWrite && !answers, books: wrongAccount != null })

  return (
    <div className={WALK_GRID_CLASS}>
      {/* Says which proposal is on screen when it changes (an approval moves on by itself). */}
      <p className="sr-only" role="status" aria-live="polite" data-ph-mask="">
        {number === null
          ? t('review_live_position', { index: position.index + 1, count: position.count, title: proposalTitle(op) })
          : t('review_live_position_numbered', { index: position.index + 1, count: position.count, number: String(number), title: proposalTitle(op) })}
      </p>

      {/* The queue: where you are and what comes next. Beside the step on a
          wide screen, with its own scroll so the current proposal stays in
          view; left out on a narrow one (the bar counts). */}
      <nav
        className="-mx-2 hidden self-start px-2 lg:sticky lg:top-16 lg:block lg:max-h-[calc(100dvh-10.5rem)] lg:overflow-y-auto"
        aria-label={t('review_queue_label')}
      >
        {groups.map((group, groupIndex) => (
          <div key={group.key}>
            <p
              className={cn('truncate pb-1 text-xs font-medium text-muted-foreground', groupIndex === 0 ? 'pt-1.5' : 'pt-4')}
              title={group.label}
              data-ph-mask=""
            >
              {group.label}
            </p>
            {group.ops.map((item) => {
              const on = item.id === op.id
              const mark = queueMarks?.get(item.id) ?? null
              return (
                <button
                  key={item.id}
                  ref={on ? currentRef : undefined}
                  type="button"
                  aria-current={on ? 'step' : undefined}
                  aria-label={[proposalNumberLabel(item, t), proposalTitle(item), mark].filter(Boolean).join(', ')}
                  title={proposalTitle(item)}
                  onClick={() => onStep(item.id)}
                  className={cn(
                    '-mx-2 flex min-h-[30px] w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70',
                    on ? 'bg-secondary font-medium text-strong' : 'hover:bg-secondary/60',
                  )}
                >
                  <ProposalNumber op={item} className="text-xs" />
                  <span className="min-w-0 flex-1 truncate" data-ph-mask="">
                    {queueName(proposalTitle(item))}
                  </span>
                  {mark ? (
                    <span className="shrink-0 text-xs font-normal text-attn" data-refused="">
                      {mark}
                    </span>
                  ) : (
                    on && <span className="shrink-0 text-xs font-normal text-muted-foreground">{tHem('queue_now')}</span>
                  )}
                </button>
              )
            })}
          </div>
        ))}
      </nav>

      <div className="flex min-w-0 flex-col max-md:pb-52 md:min-h-[calc(100dvh-7.25rem)]">
        {/* Head: what it is, who proposed it for whom and when, the amount.
            Its height is the same for a one-line and a two-line title, so the
            slots under it never move between proposals. */}
        <header>
          <div className="flex items-start gap-x-6 gap-y-2 max-sm:flex-wrap md:min-h-[4.75rem]">
            <div className="min-w-0 flex-1 basis-64">
              <h2
                ref={titleRef}
                tabIndex={-1}
                className="break-words text-xl text-strong outline-none md:line-clamp-2"
                title={proposalTitle(op)}
                data-ph-mask=""
              >
                {proposalTitle(op)}
              </h2>
              <p className="mt-0.5 break-words text-[13px] text-muted-foreground md:truncate" title={kicker} data-ph-mask="">
                {kicker}
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1 max-sm:flex-row max-sm:items-center max-sm:gap-3">
              {!answers && <ReviewAmount op={op} />}
              <ReviewFinalChip op={op} />
            </div>
          </div>
          {/* One muted line, its place kept from md up: the run of approvals
              the counterparty has, and the keys that work here (decorative:
              the buttons announce their keys). The keys are left out on a
              phone and wherever there is no fine pointer. */}
          {(streak || legend.length > 0) && (
            <div
              className={cn(
                'mt-1 min-w-0 items-center gap-x-6 text-xs text-muted-foreground md:min-h-5',
                streak ? 'flex' : 'hidden md:flex',
              )}
            >
              {streak && (
                // The name gives way before the rule does: on a phone the press stays in view.
                <p className="flex min-w-0 flex-1 items-baseline gap-x-1" data-ph-mask="">
                  <span className="min-w-0 truncate">{t('review_streak', { name: streak.name, count: streak.count })}</span>
                  {streak.rule && (
                    <span className="shrink-0">
                      {'· '}
                      {streak.rule.state === 'offered' ? (
                        <button type="button" className={QUIET_LINK_CLASS} onClick={streak.onLetRuleBook}>
                          {t('review_streak_let_rule')}
                        </button>
                      ) : (
                        <Link href={streak.rule.href} className={QUIET_LINK_CLASS}>
                          {streak.rule.state === 'auto' ? t('review_streak_rule_auto') : t('review_streak_rule')}
                        </Link>
                      )}
                    </span>
                  )}
                </p>
              )}
              {legend.length > 0 && (
                <p aria-hidden="true" className="ml-auto hidden shrink-0 items-center gap-x-3 md:pointer-fine:flex">
                  {legend.map((entry) => (
                    <span key={entry.action} className="inline-flex items-center gap-1">
                      {entry.keys.map((key) => (
                        <Kbd key={key}>{key}</Kbd>
                      ))}
                      <span className="ml-0.5">{t(LEGEND_LABEL_KEYS[entry.action])}</span>
                    </span>
                  ))}
                </p>
              )}
            </div>
          )}
        </header>

        {/* The one attention line and the period lock: a line is kept for
            them, so a proposal with a short warning sits where one without does. */}
        <div className="mt-2 space-y-2 md:min-h-5">
          {banner}
          {attention && <ReviewAttention op={op} />}
        </div>

        <div className="@container mt-4 pb-6">
          {answers ? (
            <div className="space-y-6">
              {answers}
              <ReviewHistory key={op.id} op={op} origin={origin} retrieved={retrieved} trailing={historyTrailing} />
            </div>
          ) : (
            <div className={WALK_COLUMNS_CLASS}>
              <div className="order-last min-w-0 @[700px]:order-none">
                <ReviewUnderlag op={op} viewerClassName="h-[min(62vh,640px)]" slot />
              </div>
              <div className="min-w-0 space-y-3">
                <ReviewProposal op={op} />
                <ReviewHistory key={op.id} op={op} origin={origin} retrieved={retrieved} trailing={historyTrailing} />
              </div>
            </div>
          )}
        </div>

        {/* The step's bar, always in view: the progress and the way past on
            the left, what the approval does (or what is missing) in the
            middle, Avvisa and the one primary last. Avvisa turns the bar into
            the reasons, in the same place. */}
        <div
          {...PAGE_BOTTOM_BAR_PROPS}
          className="z-10 mt-auto flex flex-wrap items-center gap-x-2 gap-y-2 border-t-hairline bg-background py-3 max-md:fixed max-md:inset-x-0 max-md:bottom-[var(--bottom-nav-h)] max-md:px-4 md:sticky md:bottom-0 md:-mb-8"
        >
          {rejectOpen && rejecting ? (
            <ReviewRejectChips
              key={`${rejecting.opId}:${rejecting.preset ?? ''}`}
              preset={rejecting.preset}
              busy={rejectDisabled ?? false}
              keyboard
              onReject={(feedback) => {
                setRejecting(null)
                onReject(feedback)
              }}
              onCancel={() => setRejecting(null)}
            />
          ) : (
            <>
              <span className="whitespace-nowrap pr-1 text-xs tabular-nums text-muted-foreground">
                {tHem('borja_progress', { index: position.index + 1, count: position.count })}
              </span>
              <Button
                variant="ghost"
                disabled={position.previous === null}
                aria-keyshortcuts="k ArrowLeft"
                onClick={() => onStep(position.previous)}
              >
                {t('review_previous')}
              </Button>
              <Button variant="ghost" aria-keyshortcuts="j ArrowRight" onClick={() => onStep(position.next)}>
                {tHem('borja_skip')}
              </Button>
              {failure ? (
                <p className="min-w-0 flex-1 basis-56 break-words text-xs text-attn max-md:order-first max-md:basis-full md:px-2" data-ph-mask="">
                  {failure.message} {failure.action}
                </p>
              ) : (
                // An armed primary always says it wants the second press, also
                // for a proposal whose footer has no consequence sentence.
                (note || gated.armed) && (
                  <p
                    className={cn(
                      'min-w-0 flex-1 basis-56 text-xs max-md:order-first max-md:basis-full md:px-2',
                      blocked || gated.armed ? 'text-attn' : 'text-muted-foreground',
                    )}
                  >
                    {[note, gated.armed ? t('approve_irreversible_again') : null].filter(Boolean).join(' ')}
                  </p>
                )
              )}
              <span className="ml-auto flex items-center justify-end gap-2 max-md:w-full max-md:[&>*]:flex-1">
                {shownPrimary && (
                  <ReviewActionButtons
                    primary={shownPrimary}
                    blocked={blocked}
                    onReject={() => openReasons(null)}
                    rejectDisabled={rejectDisabled}
                    armed={gated.armed}
                    primaryShortcut="Enter"
                    rejectShortcut="x"
                  />
                )}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
