'use client'

import { useTranslations } from 'next-intl'
import { EmptyState } from '@/components/ui/empty-state'
import { ClipboardDocumentCheckIcon } from '@/components/icons'
import { mergeLatest } from './need-model'
import { DoneDays, DoneHeadline, DoneNotReady, ProposalDecision, timeOf, useDoneLoad } from './DoneDays'
import { ProposalNumber } from '@/components/pending-operations/ProposalNumber'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import type { PendingOperation } from '@/types'

/**
 * Gjort (Att göra V8): what has been decided, newest first, a day at a time.
 * The source is the proposals that left Rutin (approved, rejected, closed),
 * read from the same route as Rutin's Historik, which the page links to: a
 * row is a line of the log, not a link, because Rutin has no address for one
 * settled proposal. The product keeps no company-wide activity feed, so
 * nothing else is listed here: the full trail is the behandlingshistorik
 * report. Where Gjort's switch is on (lib/env/att-gora-list-switch.ts, the one list's switch), HemGjort
 * lists everything handled in its place, these proposals among it.
 */

const PAGE = 50

type Row = Pick<
  PendingOperation,
  'id' | 'operation_number' | 'title' | 'status' | 'resolved_at' | 'created_at' | 'actor_type' | 'actor_label'
>

async function load(status: 'committed' | 'rejected'): Promise<{ rows: Row[]; total: number | null }> {
  const res = await fetch(`/api/pending-operations?status=${status}&order=desc&limit=${PAGE}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  return { rows: (json.data ?? []) as Row[], total: typeof json.count === 'number' ? json.count : null }
}

const whenOf = (row: Row) => row.resolved_at ?? row.created_at

async function loadDecided(): Promise<{ rows: Row[]; total: number | null }> {
  const [committed, rejected] = await Promise.all([load('committed'), load('rejected')])
  return {
    // Exactly the newest rows of the log: nothing older than what a full page reached.
    rows: mergeLatest([committed.rows, rejected.rows], PAGE, whenOf),
    total: committed.total !== null && rejected.total !== null ? committed.total + rejected.total : null,
  }
}

export function HemDone() {
  const t = useTranslations('hem')
  const proposalTitle = useProposalTitle()
  const { state, retry } = useDoneLoad(loadDecided)

  if (state.status !== 'ready') return <DoneNotReady failed={state.status === 'error'} onRetry={retry} />
  const { rows, total } = state.value
  if (rows.length === 0) {
    return <EmptyState icon={ClipboardDocumentCheckIcon} title={t('done_empty')} actionLabel={t('back_home')} actionHref="/" />
  }

  const shown = rows.length
  const more = total !== null && total > shown

  return (
    <div className="space-y-4">
      {/* The count is what is listed; the whole log's size is said when it is larger. Every row is a proposal that left Rutin. */}
      <DoneHeadline>
        {more ? t('done_headline_of', { count: shown, total: total as number }) : t('done_headline_all', { count: shown })}
      </DoneHeadline>
      <DoneDays
        rows={rows}
        when={whenOf}
        today={state.today}
        renderRow={(row) => (
          <li key={row.id} className="flex min-h-11 items-center gap-3 border-b-hairline px-2 py-2">
            <span className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">{timeOf(whenOf(row))}</span>
            <ProposalNumber op={row} className="text-xs" />
            <span className="min-w-0 flex-1 truncate text-[13px] text-strong" data-ph-mask="">
              {proposalTitle(row)}
            </span>
            <ProposalDecision status={row.status} />
          </li>
        )}
      />
    </div>
  )
}
