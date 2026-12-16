'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { EmptyState } from '@/components/ui/empty-state'
import { Button } from '@/components/ui/button'
import { ClipboardDocumentCheckIcon } from '@/components/icons'
import { ProposalNumber } from '@/components/pending-operations/ProposalNumber'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { useAttribution } from '@/lib/attribution/use-attribution'
import { shortDate } from '@/lib/inkorg/dates'
import type { GjortRow } from '@/lib/worklist/gjort'
import { useDoorName } from '@/components/inkorg/door-icon'
import { DoneDays, DoneHeadline, DoneNotReady, ProposalDecision, dayOf, timeOf, useDoneLoad } from './DoneDays'

/**
 * Gjort with its switch on (lib/env/att-gora-list-switch.ts, the one list's switch): everything that
 * was handled, newest first and a day at a time, with what it became and who
 * did it, in Gjort's own rows: "Clas Ohlson · Kvitto · du laddade upp 14:02"
 * then "Bokförd A218" on the right. A row opens what it became (the
 * verifikat, the supplier invoice, the document) or the earlier copy of a
 * file that came in again. The rows come a page at a time from
 * GET /api/worklist/gjort (lib/worklist/gjort.ts), Ladda fler for the next.
 */

interface Loaded {
  rows: GjortRow[]
  next: string | null
}

async function loadPage(cursor: string | null): Promise<Loaded> {
  const res = await fetch(cursor ? `/api/worklist/gjort?cursor=${encodeURIComponent(cursor)}` : '/api/worklist/gjort')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { data?: { rows?: GjortRow[]; next_cursor?: string | null } }
  return { rows: json.data?.rows ?? [], next: json.data?.next_cursor ?? null }
}

const whenOf = (row: GjortRow) => row.at
const firstPage = () => loadPage(null)

/** The pages read after the first one, and where Ladda fler stands. */
interface Later {
  rows: GjortRow[]
  next: string | null
  status: 'loading' | 'idle' | 'failed'
}

export function HemGjort() {
  const t = useTranslations('hem')
  const tCommon = useTranslations('common')
  const { state, retry } = useDoneLoad(firstPage)
  const [later, setLater] = useState<Later | null>(null)

  if (state.status !== 'ready') return <DoneNotReady failed={state.status === 'error'} onRetry={retry} />
  const rows = later ? [...state.value.rows, ...later.rows] : state.value.rows
  const next = later ? later.next : state.value.next
  if (rows.length === 0 && !next) {
    return <EmptyState icon={ClipboardDocumentCheckIcon} title={t('gjort_empty')} actionLabel={t('back_home')} actionHref="/" />
  }

  const loadMore = () => {
    if (!next) return
    const cursor = next
    setLater((current) => ({ rows: current?.rows ?? [], next: cursor, status: 'loading' }))
    loadPage(cursor)
      .then((page) => setLater((current) => ({ rows: [...(current?.rows ?? []), ...page.rows], next: page.next, status: 'idle' })))
      .catch(() => setLater((current) => ({ rows: current?.rows ?? [], next: cursor, status: 'failed' })))
  }

  const shown = rows.length
  return (
    <div className="space-y-4">
      {/* The count is what is listed; while more can be read it is the latest. */}
      <DoneHeadline>{next ? t('gjort_headline_latest', { count: shown }) : t('gjort_headline_all', { count: shown })}</DoneHeadline>
      <DoneDays rows={rows} when={whenOf} today={state.today} renderRow={(row) => <GjortLine key={row.key} row={row} />} />
      {next && (
        <div className="flex justify-center">
          <Button type="button" variant="ghost" loading={later?.status === 'loading'} onClick={loadMore}>
            {later?.status === 'failed' ? tCommon('retry') : tCommon('load_more')}
          </Button>
        </div>
      )}
    </div>
  )
}

/** One handled thing on one line: when, what it is and where it came from, and what it became. */
function GjortLine({ row }: { row: GjortRow }) {
  const t = useTranslations('hem')
  const tKind = useTranslations('inbox_workspace')
  const tFolder = useTranslations('arkiv')
  // The door's name as Vägar in and Inkommande's rows give it (Gmail, Inkorgsadress, Peppol).
  const doorName = useDoorName()
  const locale = useLocale()
  const proposalTitle = useProposalTitle()
  const { format } = useAttribution()

  const who = row.actor ? format({ actorType: row.actor.type, actorLabel: row.actor.label, userId: row.actor.user_id }, { inline: true }) : null
  // When it came in: its time on the day it was handled, else its date.
  const arrived = row.arrived_at ? (dayOf(row.arrived_at) === dayOf(row.at) ? timeOf(row.arrived_at) : shortDate(row.arrived_at, locale)) : ''

  const door = (): string | null => {
    switch (row.door) {
      case null:
        return null
      case 'upload':
        return row.sent_by_viewer ? t('gjort_door_upload_you', { time: arrived }) : t('gjort_door_upload', { time: arrived })
      case 'bank_feed':
      case 'bank_file':
        return t('gjort_door_bank')
      default:
        return t('gjort_door_other', { door: doorName(row.door), time: arrived })
    }
  }

  const outcome = (): string => {
    const o = row.outcome
    switch (o.kind) {
      case 'booked':
        return who ? t('gjort_booked_by', { voucher: o.voucher, who }) : t('gjort_booked', { voucher: o.voucher })
      case 'registered':
        return who ? t('gjort_registered_by', { who }) : t('gjort_registered')
      case 'saved':
        return t('gjort_saved', { folder: tFolder(`folder_${o.folder}`) })
      case 'removed':
        return who ? t('gjort_removed_by', { who }) : t('gjort_removed')
      case 'same_file': {
        if (!o.earlier_at || !o.earlier) return t('gjort_same_file')
        const date = shortDate(o.earlier_at, locale)
        if (o.earlier === 'booked') return o.voucher ? t('gjort_same_file_booked', { date, voucher: o.voucher }) : t('gjort_same_file_booked_plain', { date })
        if (o.earlier === 'arkiv') return t('gjort_same_file_arkiv', { date })
        return t('gjort_same_file_inbox', { date })
      }
      case 'decided':
        return ''
    }
  }

  const name =
    row.proposal ? proposalTitle(row.proposal) : (row.name ?? (row.kind === 'booking' ? t('gjort_unnamed_booking') : t('gjort_unnamed')))
  const meta = [row.doc_kind ? tKind(row.doc_kind) : null, door()].filter((part): part is string => !!part).join(' · ')

  const line = (
    <>
      <span className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">{timeOf(row.at)}</span>
      {row.proposal && <ProposalNumber op={row.proposal} className="text-xs" />}
      <span className="min-w-0 flex-1 truncate text-[13px]" data-ph-mask="">
        <span className="text-strong">{name}</span>
        {/* On a phone the name and what it became get the row: the kind and the door wait for a wider screen. */}
        {meta && <span className="hidden text-muted-foreground sm:inline">{` · ${meta}`}</span>}
      </span>
      {row.outcome.kind === 'decided' ? (
        <ProposalDecision status={row.outcome.status} />
      ) : (
        <span className="min-w-0 max-w-[45%] shrink-0 truncate text-right text-xs text-muted-foreground">{outcome()}</span>
      )}
    </>
  )

  return (
    <li className="border-b-hairline">
      {row.href ? (
        <Link
          href={row.href}
          className="flex min-h-11 items-center gap-3 px-2 py-2 transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {line}
        </Link>
      ) : (
        <div className="flex min-h-11 items-center gap-3 px-2 py-2">{line}</div>
      )}
    </li>
  )
}
