'use client'

import { useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { PagerButtons } from '@/components/common/DetailPager'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { DocumentPreview, DrawnPdf } from '@/components/bookkeeping/DocumentPreview'
import { AccountNamesContext, OperationPreview } from '@/components/pending-operations/OperationPreview'
import { REVIEW_DRAWER_WIDE_CLASS, ReviewAmount, ReviewAttention, ReviewFinalChip, ReviewProposal, WALK_COLUMNS_CLASS } from '@/components/pending-operations/ProposalReview'
import { documentPreviewKind } from '@/lib/documents/preview-kind'
import { docsUrlFor } from '@/lib/api/v1/error-docs'
import { openCompanyHref } from '@/lib/company/open-link'
import { approverAttribution, type Approval } from '@/lib/pending-operations/approver'
import { resolveWalkKey } from '@/lib/pending-operations/review-walk-keys'
import { isEditableTarget } from '@/lib/hooks/detail-pager-guards'
import { cn, formatDate, formatDateTime } from '@/lib/utils'
import type { ActivityRow } from '@/lib/byra/activity'
import type { ActivityDocument } from '@/lib/byra/activity-documents'
import type { ActivityEntryDetail } from '@/lib/byra/activity-entry'
import type { ActivityProposalDetail } from '@/lib/byra/activity-proposal'
import { useActorWords, useAttributionWords } from './activity-words'

/** The refusals a person can act on, each with its own next step; any other reads the agent's answer. */
const NEXT_STEP_KINDS = new Set([
  'scope_denied',
  'company_access_denied',
  'unattended_write_blocked',
  'test_key_write_blocked',
  'package_off',
  'capability_denied',
])

const SECTION_TITLE_CLASS = 'text-[15px] font-medium text-strong'
const SLOT_LABEL_CLASS = 'mb-1 text-xs font-medium text-muted-foreground'
const PAPER_CLASS = 'h-[56vh] w-full overflow-y-auto rounded-lg bg-white shadow-raised @[700px]:h-[min(68vh,680px)]'

/**
 * One line of the byrå's Aktivitet, opened. Every kind has the same two
 * slots, the underlag on the left and what it became on the right, so the
 * eye stays put while the drawer steps through the list (the arrow keys, or
 * j and k): a booked verifikat with how it came in, a proposal as it waits in
 * the client's Att godkänna, or a write that stopped, with what to do and,
 * for whoever builds the connection, the code and the request it answered.
 */
export function ActivityDrawer({
  row,
  what,
  position,
  onStep,
  onClose,
}: {
  row: ActivityRow | null
  what: string
  /** The line's place in the list as it is filtered, 1-based. */
  position: { index: number; total: number }
  onStep: (step: 1 | -1) => void
  onClose: () => void
}) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  const hasPrevious = position.index > 1
  const hasNext = position.index < position.total

  const open = row !== null
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      const action = resolveWalkKey(event, {
        overlayOpen: false,
        typing: isEditableTarget(event.target),
        onControl: false,
        hasNext,
        hasPrevious,
        canApprove: false,
        canReject: false,
        books: false,
      })
      if (action === 'next') onStep(1)
      else if (action === 'previous') onStep(-1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, hasNext, hasPrevious, onStep])

  const title = !row ? '' : row.state === 'booked' ? `${row.voucher ?? ''} · ${what}` : row.state === 'stopped' ? t('stopped_title', { what }) : what

  return (
    <SlideOver open={open} onOpenChange={(next) => !next && onClose()}>
      <SlideOverContent
        aria-describedby={undefined}
        className={cn(REVIEW_DRAWER_WIDE_CLASS, 'focus:outline-none')}
        // The drawer itself takes the focus, not its first button: the arrow keys step, and no control stands ringed meanwhile.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
        }}
      >
        {row && (
          <>
            <SlideOverHeader
              kicker={`${row.companyName} · ${actorWords(row)}`}
              title={title}
              actions={
                position.total > 1 && (
                  <PagerButtons index={position.index} total={position.total} onPrevious={hasPrevious ? () => onStep(-1) : null} onNext={hasNext ? () => onStep(1) : null} />
                )
              }
            />
            {row.state === 'booked' && row.entryId && <BookedBody row={row} entryId={row.entryId} />}
            {row.state === 'waiting' && row.operationId && <WaitingBody row={row} operationId={row.operationId} />}
            {row.state === 'stopped' && <StoppedBody row={row} />}
          </>
        )}
      </SlideOverContent>
    </SlideOver>
  )
}

type Answer<T> = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; detail: T }

/**
 * The opened line's detail. The answer is kept with the address it answers,
 * so another line, or a retry, reads as loading until its own answer lands.
 */
function useDetail<T>(url: string): { answer: Answer<T>; retry: () => void } {
  const [attempt, setAttempt] = useState(0)
  const request = `${url}#${attempt}`
  const [landed, setLanded] = useState<{ request: string; answer: Answer<T> } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as { data: T }
        if (!controller.signal.aborted) setLanded({ request, answer: { kind: 'ready', detail: body.data } })
      })
      .catch(() => {
        if (!controller.signal.aborted) setLanded({ request, answer: { kind: 'failed' } })
      })
    return () => controller.abort()
  }, [url, request])
  return { answer: landed?.request === request ? landed.answer : { kind: 'loading' }, retry: () => setAttempt((n) => n + 1) }
}

/** The two slots. Where the drawer is narrow (a phone), what was booked comes first: the file is tall. */
function Slots({ underlag, children }: { underlag: ReactNode; children: ReactNode }) {
  const t = useTranslations('byra_activity')
  return (
    <div className="@container">
      <div className={WALK_COLUMNS_CLASS}>
        <section className="order-last min-w-0 @[700px]:sticky @[700px]:top-0 @[700px]:order-none" aria-label={t('section_underlag')}>
          <h3 className={SLOT_LABEL_CLASS}>{t('section_underlag')}</h3>
          {underlag}
        </section>
        <div className="min-w-0 space-y-6">{children}</div>
      </div>
    </div>
  )
}

function SlotsLoading() {
  return (
    <LateReveal>
      <Slots underlag={<Skeleton className="h-[56vh] w-full rounded-lg @[700px]:h-[min(68vh,680px)]" />}>
        <div className="space-y-3">
          <Skeleton className="h-5 w-1/3" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Slots>
    </LateReveal>
  )
}

/** The slot when there is no file: it keeps its place and says why. */
function NoFile({ children }: { children: ReactNode }) {
  return <p className="flex min-h-36 items-center justify-center rounded-lg bg-muted px-6 py-6 text-center text-[13px] text-foreground">{children}</p>
}

function Papers({ documents }: { documents: readonly ActivityDocument[] }) {
  return (
    <div className="space-y-4">
      {documents.map((doc) => (
        <UnderlagPaper key={doc.id} doc={doc} />
      ))}
    </div>
  )
}

function UnderlagPaper({ doc }: { doc: ActivityDocument }) {
  const t = useTranslations('byra_activity')
  const kind = documentPreviewKind(doc.mime, doc.fileName)
  const failed = <NoFile>{t('underlag_failed')}</NoFile>
  return (
    <figure className="space-y-1.5">
      {!doc.url ? (
        failed
      ) : kind === 'pdf' ? (
        <DrawnPdf src={doc.url} label={doc.fileName} fallback={failed} className={PAPER_CLASS} />
      ) : kind === 'image' || kind === 'html' ? (
        <div className={PAPER_CLASS}>
          <DocumentPreview src={doc.url} kind={kind} label={doc.fileName} fallback={failed} className="h-full w-full" imageClassName="block w-full" />
        </div>
      ) : (
        <NoFile>{t('underlag_no_preview')}</NoFile>
      )}
      <figcaption className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span className="truncate">{doc.fileName}</span>
        {doc.url && (
          <a href={doc.url} target="_blank" rel="noreferrer" className={cn(QUIET_LINK_CLASS, 'shrink-0')}>
            {t('open_file')}
          </a>
        )}
      </figcaption>
    </figure>
  )
}

function BookedBody({ row, entryId }: { row: ActivityRow; entryId: string }) {
  const t = useTranslations('byra_activity')
  const { answer, retry } = useDetail<ActivityEntryDetail>(`/api/byra/activity/${row.companyId}/entries/${entryId}`)
  return (
    <>
      <SlideOverBody>
        {answer.kind === 'loading' && <SlotsLoading />}
        {answer.kind === 'failed' && <LoadError title={t('entry_failed')} onRetry={retry} />}
        {answer.kind === 'ready' && (
          <Slots underlag={answer.detail.documents.length > 0 ? <Papers documents={answer.detail.documents} /> : <NoFile><WhyNoFile row={row} detail={answer.detail} /></NoFile>}>
            <section aria-label={t('section_lines')}>
              <h3 className={SECTION_TITLE_CLASS}>{t('section_lines')}</h3>
              <p className="mb-2 text-xs text-muted-foreground date-figures">{formatDate(answer.detail.entryDate)}</p>
              <VoucherLinesTable lines={answer.detail.lines} accountNames={answer.detail.accountNames} redundantTexts={[answer.detail.description]} showTotals aria-label={t('section_lines')} />
            </section>
            <Trail detail={answer.detail} />
          </Slots>
        )}
      </SlideOverBody>
      <SlideOverFooter>
        <Button asChild>
          <Link href={openCompanyHref(row.companyId, `/bookkeeping/${entryId}`)}>{t('open_entry')}</Link>
        </Button>
      </SlideOverFooter>
    </>
  )
}

/** Why a verifikat shows no file: it lacks one, it rests on an invoice, a salary run or the körjournal in the client's own books, or it needs none. */
function WhyNoFile({ row, detail }: { row: ActivityRow; detail: ActivityEntryDetail }) {
  const t = useTranslations('byra_activity')
  if (row.missingUnderlag) return t('no_file_missing')
  const [reference] = detail.references
  return reference ? t(`no_file_${reference.type}`, { number: reference.number ?? '' }) : t('no_file_needed')
}

function Trail({ detail }: { detail: ActivityEntryDetail }) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  const words = useAttributionWords()
  const { proposal, booked, voucher } = detail
  const approvedText = (approval: Approval | null, approverName: string | null) => {
    if (approval?.kind === 'rule') return t('trail_approved_rule')
    const who = approval ? approverAttribution(approval, approverName, words) : null
    return who ? t('trail_approved', { who }) : t('trail_approved_plain')
  }
  return (
    <section aria-label={t('section_trail')}>
      <h3 className={cn(SECTION_TITLE_CLASS, 'mb-2')}>{t('section_trail')}</h3>
      <ol className="space-y-1.5 text-sm">
        {proposal && <TrailStep at={proposal.at}>{t('trail_proposed', { who: actorWords(proposal) })}</TrailStep>}
        {proposal && <TrailStep at={proposal.approvedAt}>{approvedText(proposal.approval, proposal.approverName)}</TrailStep>}
        <TrailStep at={booked.at}>{t('trail_booked', { voucher, who: actorWords(booked) })}</TrailStep>
      </ol>
    </section>
  )
}

function TrailStep({ at, children }: { at: string | null; children: ReactNode }) {
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 text-foreground">{children}</span>
      {at && <span className="shrink-0 text-xs text-muted-foreground date-figures">{formatDateTime(at)}</span>}
    </li>
  )
}

function WaitingBody({ row, operationId }: { row: ActivityRow; operationId: string }) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  const { answer, retry } = useDetail<ActivityProposalDetail>(`/api/byra/activity/${row.companyId}/proposals/${operationId}`)
  return (
    <>
      <SlideOverBody>
        {answer.kind === 'loading' && <SlotsLoading />}
        {answer.kind === 'failed' && <LoadError title={t('proposal_failed')} onRetry={retry} />}
        {answer.kind === 'ready' && (
          <Slots
            underlag={
              answer.detail.documents.length > 0 ? (
                <Papers documents={answer.detail.documents} />
              ) : (
                <NoFile>{t(answer.detail.expectsUnderlag ? 'no_file_proposal_missing' : 'no_file_proposal')}</NoFile>
              )
            }
          >
            <AccountNamesContext.Provider value={answer.detail.accountNames}>
              <div className="flex items-center gap-3 empty:hidden">
                <ReviewAmount op={answer.detail.op} className="min-w-0 flex-1" />
                <ReviewFinalChip op={answer.detail.op} />
              </div>
              <ReviewAttention op={answer.detail.op} />
              {answer.detail.op.operation_type === 'link_document_to_voucher' ? (
                // Its full review reads the verifikat from the active company, which is not this client.
                <OperationPreview op={answer.detail.op} template />
              ) : (
                <ReviewProposal op={answer.detail.op} />
              )}
            </AccountNamesContext.Provider>
            <section aria-label={t('section_trail')}>
              <h3 className={cn(SECTION_TITLE_CLASS, 'mb-2')}>{t('section_trail')}</h3>
              <ol className="space-y-1.5 text-sm">
                <TrailStep at={row.at}>{t('trail_proposed', { who: actorWords(row) })}</TrailStep>
                <TrailStep at={null}>{t('trail_waits')}</TrailStep>
              </ol>
            </section>
          </Slots>
        )}
      </SlideOverBody>
      <SlideOverFooter>
        <Button asChild>
          <Link href={openCompanyHref(row.companyId, `/pending/${operationId}`)}>{t('open_pending')}</Link>
        </Button>
      </SlideOverFooter>
    </>
  )
}

function StoppedBody({ row }: { row: ActivityRow }) {
  const t = useTranslations('byra_activity')
  const kind = row.errorKind ?? 'execution'
  const code = row.errorCode ?? null
  const nextKey = code?.startsWith('CONNECTION_') ? 'next_connection_limit' : NEXT_STEP_KINDS.has(kind) ? `next_${kind}` : 'next_execution'
  const facts: Array<[string, string]> = [
    ...(code ? [[t('builders_code'), code] as [string, string]] : []),
    [t('builders_tool'), row.tool ?? ''],
    ...(row.requestId ? [[t('builders_request'), row.requestId] as [string, string]] : []),
  ]
  return (
    <>
      <SlideOverBody>
        <div className="@container">
          <div className={WALK_COLUMNS_CLASS}>
            <div className="min-w-0 space-y-6">
              <section>
                <h3 className={SECTION_TITLE_CLASS}>{t('nothing_booked')}</h3>
                {row.message && <p className="mt-1 break-words text-sm text-foreground">{row.message}</p>}
                <p className="mt-1 text-xs text-muted-foreground">
                  <span className="date-figures">{formatDateTime(row.at)}</span>
                  {(row.count ?? 1) > 1 && ` · ${t('repeated', { count: row.count ?? 1 })}`}
                </p>
              </section>
              <section>
                <h3 className={SECTION_TITLE_CLASS}>{t('next_label')}</h3>
                <p className="mt-1 text-sm text-foreground">{t(nextKey as never)}</p>
              </section>
            </div>
            <section className="min-w-0">
              <h3 className={SECTION_TITLE_CLASS}>{t('builders_label')}</h3>
              <dl className="mt-2 text-sm">
                {facts.map(([label, value]) => (
                  <div key={label} className="flex min-h-9 items-baseline justify-between gap-4 border-b-hairline py-2">
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 break-all text-right font-mono text-[13px]">{value}</dd>
                  </div>
                ))}
              </dl>
              {code && (
                <a href={docsUrlFor(code)} target="_blank" rel="noreferrer" className={cn(QUIET_LINK_CLASS, 'mt-3 inline-block')}>
                  {t('builders_docs')}
                </a>
              )}
            </section>
          </div>
        </div>
      </SlideOverBody>
      <SlideOverFooter>
        <Button asChild>
          <Link href={openCompanyHref(row.companyId, null)}>{t('open_client')}</Link>
        </Button>
      </SlideOverFooter>
    </>
  )
}
