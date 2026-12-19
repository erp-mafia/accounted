'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { DocumentPreview, DrawnPdf } from '@/components/bookkeeping/DocumentPreview'
import { documentPreviewKind } from '@/lib/documents/preview-kind'
import { docsUrlFor } from '@/lib/api/v1/error-docs'
import { openCompanyHref } from '@/lib/company/open-link'
import { roundOre } from '@/lib/money'
import { cn, formatAmount, formatDate, formatDateTime } from '@/lib/utils'
import type { ActivityRow } from '@/lib/byra/activity'
import type { ActivityEntryDetail, ActivityParty } from '@/lib/byra/activity-entry'
import { useActorWords } from './activity-words'
import { approverAttribution, type Approval } from '@/lib/pending-operations/approver'
import { attributionWordsFrom } from '@/lib/attribution/format-actor'

/** The refusals a person can act on, each with its own next step; any other reads the agent's answer. */
const NEXT_STEP_KINDS = new Set([
  'scope_denied',
  'company_access_denied',
  'unattended_write_blocked',
  'test_key_write_blocked',
  'package_off',
  'capability_denied',
])

const SECTION_LABEL_CLASS = 'mb-2 text-xs font-medium text-muted-foreground'

/**
 * One line of the byrå's Aktivitet, opened (A2/A3 of the canvas): a booked
 * verifikat with its underlag beside its lines and how it came in, a
 * proposal waiting in the client's Att godkänna, or a write that stopped,
 * with what to do and, for whoever builds the connection, the code and the
 * request it answered.
 */
export function ActivityDrawer({ row, what, onClose }: { row: ActivityRow | null; what: string; onClose: () => void }) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  const kicker = row ? `${row.companyName} · ${actorWords(row)}` : ''
  const title = !row
    ? ''
    : row.state === 'booked'
      ? `${row.voucher ?? ''} · ${what}`
      : row.state === 'stopped'
        ? t('stopped_title', { what })
        : what

  return (
    <SlideOver open={row !== null} onOpenChange={(open) => !open && onClose()}>
      <SlideOverContent aria-describedby={undefined}>
        {row && (
          <>
            <SlideOverHeader kicker={kicker} title={title} />
            {row.state === 'booked' && row.entryId && <BookedBody row={row} entryId={row.entryId} />}
            {row.state === 'waiting' && <WaitingBody row={row} />}
            {row.state === 'stopped' && <StoppedBody row={row} />}
          </>
        )}
      </SlideOverContent>
    </SlideOver>
  )
}

type EntryState = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; detail: ActivityEntryDetail }

function BookedBody({ row, entryId }: { row: ActivityRow; entryId: string }) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  const [attempt, setAttempt] = useState(0)
  // The answer is kept with the request it answers: another line, or a retry, reads as loading until its own answer lands.
  const request = `${row.companyId}/${entryId}/${attempt}`
  const [answer, setAnswer] = useState<{ request: string; state: EntryState } | null>(null)
  const state: EntryState = answer?.request === request ? answer.state : { kind: 'loading' }

  useEffect(() => {
    let live = true
    fetch(`/api/byra/activity/${row.companyId}/entries/${entryId}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as { data: ActivityEntryDetail }
        if (live) setAnswer({ request, state: { kind: 'ready', detail: body.data } })
      })
      .catch(() => {
        if (live) setAnswer({ request, state: { kind: 'failed' } })
      })
    return () => {
      live = false
    }
  }, [row.companyId, entryId, request])

  const party = (p: ActivityParty) => actorWords(p)
  const tAttribution = useTranslations('attribution')
  const approvedText = (approval: Approval | null, approverName: string | null) => {
    if (approval?.kind === 'rule') return t('trail_approved_rule')
    const who = approval ? approverAttribution(approval, approverName, attributionWordsFrom(tAttribution as unknown as (key: string, values?: Record<string, string>) => string)) : null
    return who ? t('trail_approved', { who }) : t('trail_approved_plain')
  }

  return (
    <>
      <SlideOverBody className="space-y-5">
        {state.kind === 'loading' && (
          <LateReveal>
            <div className="space-y-3">
              <Skeleton className="h-64 w-full" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          </LateReveal>
        )}
        {state.kind === 'failed' && <LoadError title={t('entry_failed')} onRetry={() => setAttempt((n) => n + 1)} />}
        {state.kind === 'ready' && (
          <>
            <section aria-label={t('section_underlag')}>
              <h3 className={SECTION_LABEL_CLASS}>{t('section_underlag')}</h3>
              {state.detail.documents.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('no_underlag')}</p>
              ) : (
                <div className="space-y-3">
                  {state.detail.documents.map((doc) => (
                    <UnderlagPaper key={doc.id} doc={doc} />
                  ))}
                </div>
              )}
            </section>

            <section aria-label={t('section_lines')}>
              <h3 className={SECTION_LABEL_CLASS}>
                {t('section_lines')} · <span className="date-figures">{formatDate(state.detail.entryDate)}</span>
              </h3>
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr>
                    <th className={VTH_CLASS}>{t('col_account')}</th>
                    <th className={cn(VTH_CLASS, 'text-right')}>{t('col_debit')}</th>
                    <th className={cn(VTH_CLASS, 'text-right pr-0')}>{t('col_credit')}</th>
                  </tr>
                </thead>
                <tbody>
                  {state.detail.lines.map((line, index) => (
                    <tr key={`${line.accountNumber}-${index}`}>
                      <td className={cn(VTD_CLASS, 'min-w-0')}>
                        <span className="font-mono text-[13px] tabular-nums">{line.accountNumber}</span>
                        {line.accountName && <span className="ml-2 text-muted-foreground">{line.accountName}</span>}
                      </td>
                      <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{line.debit ? formatAmount(line.debit) : ''}</td>
                      <td className={cn(VTD_CLASS, 'text-right tabular-nums pr-0')}>{line.credit ? formatAmount(line.credit) : ''}</td>
                    </tr>
                  ))}
                  <tr>
                    <td className={TOTAL_TD_CLASS}>{t('sum')}</td>
                    <td className={cn(TOTAL_TD_CLASS, 'text-right')}>{formatAmount(roundOre(state.detail.lines.reduce((s, l) => s + l.debit, 0)))}</td>
                    <td className={cn(TOTAL_TD_CLASS, 'text-right pr-0')}>{formatAmount(roundOre(state.detail.lines.reduce((s, l) => s + l.credit, 0)))}</td>
                  </tr>
                </tbody>
              </table>
            </section>

            <section aria-label={t('section_trail')}>
              <h3 className={SECTION_LABEL_CLASS}>{t('section_trail')}</h3>
              <ol className="space-y-1.5 text-sm">
                {state.detail.proposal && (
                  <TrailStep at={state.detail.proposal.at}>
                    {t('trail_proposed', { who: party(state.detail.proposal) })}
                  </TrailStep>
                )}
                {state.detail.proposal && (
                  <TrailStep at={state.detail.proposal.approvedAt}>{approvedText(state.detail.proposal.approval, state.detail.proposal.approverName)}</TrailStep>
                )}
                <TrailStep at={state.detail.booked.at}>
                  {t('trail_booked', { voucher: state.detail.voucher, who: party(state.detail.booked) })}
                </TrailStep>
              </ol>
            </section>
          </>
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

function TrailStep({ at, children }: { at: string | null; children: React.ReactNode }) {
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 text-foreground">{children}</span>
      {at && <span className="shrink-0 text-xs text-muted-foreground date-figures">{formatDateTime(at)}</span>}
    </li>
  )
}

function UnderlagPaper({ doc }: { doc: ActivityEntryDetail['documents'][number] }) {
  const t = useTranslations('byra_activity')
  const kind = documentPreviewKind(doc.mime, doc.fileName)
  const failed = <p className="px-1 py-2 text-xs text-muted-foreground">{t('underlag_failed')}</p>
  const paper = 'max-h-[360px] w-full overflow-hidden rounded-sm bg-white aspect-[210/297]'
  return (
    <figure className="space-y-1.5">
      {!doc.url ? (
        failed
      ) : kind === 'pdf' ? (
        <div className={paper}>
          <DrawnPdf src={doc.url} label={doc.fileName} fallback={failed} className="h-full w-full overflow-hidden" />
        </div>
      ) : kind === 'image' || kind === 'html' ? (
        <div className={paper}>
          <DocumentPreview
            src={doc.url}
            kind={kind}
            label={doc.fileName}
            fallback={failed}
            className="h-full w-full"
            imageClassName="block h-full w-full object-contain object-top"
          />
        </div>
      ) : null}
      <figcaption className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span className="truncate">{doc.fileName}</span>
        {doc.url && (
          <a href={doc.url} target="_blank" rel="noreferrer" className="shrink-0 underline decoration-border underline-offset-4 hover:text-foreground">
            {t('open_file')}
          </a>
        )}
      </figcaption>
    </figure>
  )
}

function WaitingBody({ row }: { row: ActivityRow }) {
  const t = useTranslations('byra_activity')
  const actorWords = useActorWords()
  return (
    <>
      <SlideOverBody className="space-y-5">
        <ol className="space-y-1.5 text-sm">
          <TrailStep at={row.at}>{t('trail_proposed', { who: actorWords(row) })}</TrailStep>
        </ol>
        <p className="text-sm text-foreground">{t('waiting_where')}</p>
      </SlideOverBody>
      <SlideOverFooter>
        {row.operationId && (
          <Button asChild>
            <Link href={openCompanyHref(row.companyId, `/pending/${row.operationId}`)}>{t('open_pending')}</Link>
          </Button>
        )}
      </SlideOverFooter>
    </>
  )
}

function StoppedBody({ row }: { row: ActivityRow }) {
  const t = useTranslations('byra_activity')
  const kind = row.errorKind ?? 'execution'
  const nextKey = NEXT_STEP_KINDS.has(kind) ? `next_${kind}` : 'next_execution'
  const code = row.errorCode ?? null
  return (
    <>
      <SlideOverBody className="space-y-5">
        <section>
          <p className="text-sm font-medium text-strong">{t('nothing_booked')}</p>
          {row.message && <p className="mt-1 text-sm text-foreground">{row.message}</p>}
          {(row.count ?? 1) > 1 && <p className="mt-1 text-xs text-muted-foreground">{t('repeated', { count: row.count ?? 1 })}</p>}
        </section>
        <section>
          <h3 className={SECTION_LABEL_CLASS}>{t('next_label')}</h3>
          <p className="text-sm text-foreground">{t(nextKey as never)}</p>
        </section>
        <section className="border-t-hairline pt-4">
          <h3 className={SECTION_LABEL_CLASS}>{t('builders_label')}</h3>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            {code && (
              <>
                <dt className="text-muted-foreground">{t('builders_code')}</dt>
                <dd className="font-mono text-[13px]">{code}</dd>
              </>
            )}
            <dt className="text-muted-foreground">{t('builders_tool')}</dt>
            <dd className="break-all font-mono text-[13px]">{row.tool}</dd>
            {row.requestId && (
              <>
                <dt className="text-muted-foreground">{t('builders_request')}</dt>
                <dd className="break-all font-mono text-[13px]">{row.requestId}</dd>
              </>
            )}
          </dl>
          {code && (
            <a href={docsUrlFor(code)} target="_blank" rel="noreferrer" className="mt-2 inline-block text-sm underline decoration-border underline-offset-4 hover:decoration-foreground">
              {t('builders_docs')}
            </a>
          )}
        </section>
      </SlideOverBody>
      <SlideOverFooter>
        <Button asChild>
          <Link href={openCompanyHref(row.companyId, null)}>{t('open_client')}</Link>
        </Button>
      </SlideOverFooter>
    </>
  )
}
