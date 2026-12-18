'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table-classes'
import { ChevronRightIcon } from '@/components/icons'
import { toBookAmountLabel, toBookIsMoneyIn } from '@/lib/bookkeeping/to-book'
import type { NextStepList, NextStepPlace, NextStepRow } from '@/lib/worklist/next-step-list'
import { cn, formatDate } from '@/lib/utils'

/** A group's heading, as Hem draws its groups: a 12px label over a hairline, the count beside it. */
const BAND_CLASS = 'flex min-h-11 items-end gap-2 border-b-hairline px-2 pb-1.5 pt-4 text-xs font-medium text-muted-foreground'

/** The id a row's element carries, so the keys can bring it into view. */
export function rowElementId(key: string): string {
  return `inkorg-rad-${key.replace(/[^A-Za-z0-9-]/g, '-')}`
}

/** A row's name: a letter to handle says so, and who it is from; every other row is named as Att bokföra names it. */
export function useRowName(): (row: NextStepRow) => string {
  const tGroups = useTranslations('att_gora_list')
  const tList = useTranslations('to_book_list')
  return (row) =>
    row.subject.kind === 'task'
      ? row.name
        ? tGroups('hantera_row', { sender: row.name })
        : tGroups('hantera_row_unnamed')
      : row.name || tList('unnamed')
}

/** The group words, by place: the verbs of the next step. */
export function useGroupLabel(): (place: NextStepPlace) => string {
  const tGroups = useTranslations('att_gora_list')
  const labels: Record<NextStepPlace, string> = {
    svara: tGroups('group_svara'),
    hantera: tGroups('group_hantera'),
    betala: tGroups('group_betala'),
    koppla: tGroups('group_koppla'),
    bokfor: tGroups('group_bokfor'),
    hitta: tGroups('group_hitta'),
    godkann: tGroups('group_godkann'),
    pa_vag: tGroups('group_pa_vag'),
  }
  return (place) => labels[place]
}

/**
 * The decision inbox's list: one row per affär under the verb of its next
 * step, most urgent group first, with På väg folded at the foot. A row is one
 * line: its name and, where it is late, the red Förfallen; its date when the
 * list has the room (`compact` beside the pane drops it, and a phone's width);
 * its amount. The
 * open row is on the selected wash. A row is a button (the keys move the
 * focus between them, Enter opens one); pressing it opens the row
 * (`onOpen`). Nothing is decided here.
 */
export function DecisionList({
  list,
  openKey,
  compact,
  onOpen,
  proposalCount,
  proposalsRead,
  exactCount,
  onPressExact,
  onTheWayOpen,
  onToggleOnTheWay,
}: {
  list: NextStepList
  openKey: string | null
  /** Beside the pane: the date column waits for a wider list. */
  compact: boolean
  onOpen: (key: string) => void
  /** How many proposals wait in all, beyond the ones read. */
  proposalCount: number
  /** How many proposals the list reads at most. */
  proposalsRead: number
  /** The exact matches under Koppla the press confirms; 0 hides the press (and for a viewer). */
  exactCount: number
  onPressExact: () => void
  onTheWayOpen: boolean
  onToggleOnTheWay: () => void
}) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const nameOf = useRowName()
  const groupLabel = useGroupLabel()

  const renderRow = (row: NextStepRow, quiet = false) => {
    const open = row.key === openKey
    const name = nameOf(row)
    return (
      <li
        key={row.key}
        className={cn('group relative flex h-11 items-center gap-3 border-b-hairline px-2 text-sm', open ? 'bg-secondary' : 'hover:bg-secondary/35')}
      >
        <button
          type="button"
          id={rowElementId(row.key)}
          data-inbox-row={row.key}
          aria-current={open ? 'true' : undefined}
          onClick={() => onOpen(row.key)}
          className={cn(
            'min-w-0 flex-1 truncate text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/70',
            quiet ? 'text-muted-foreground' : open ? 'font-medium text-strong' : 'text-strong',
          )}
          data-ph-mask=""
        >
          {name}
        </button>
        {/* The one exception a row shows: late with money left. */}
        {row.overdue && (
          <Badge variant="destructive" className="shrink-0">
            {t('overdue')}
          </Badge>
        )}
        {/* The date where the list has the room: never beside the pane, never on a phone. */}
        {!compact && (
          <span
            className={cn(
              'date-figures hidden w-24 shrink-0 whitespace-nowrap text-right text-xs @xl:inline',
              row.overdue ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {row.date ? formatDate(row.date) : ''}
          </span>
        )}
        <span
          className={cn(
            'min-w-16 shrink-0 whitespace-nowrap text-right tabular-nums',
            quiet ? 'text-muted-foreground' : toBookIsMoneyIn(row.figure) ? 'text-success' : 'text-strong',
          )}
          data-ph-mask=""
        >
          {toBookAmountLabel(row.figure)}
        </span>
      </li>
    )
  }

  return (
    <div className={cn(LIST_BLEED_CLASS, '@container min-w-0')}>
      {list.groups.map(({ group, rows }) => (
        <section key={group} aria-labelledby={`inkorg-grupp-${group}`} className="stagger-enter">
          <h2 id={`inkorg-grupp-${group}`} className={BAND_CLASS}>
            <span>{groupLabel(group)}</span>
            <span className="font-normal tabular-nums">{group === 'godkann' ? Math.max(rows.length, proposalCount) : rows.length}</span>
            {group === 'koppla' && exactCount > 0 && (
              <Button variant="outline" className="-mb-0.5 ml-auto" onClick={onPressExact}>
                {tGroups('exact_press', { count: exactCount })}
              </Button>
            )}
          </h2>
          <ul>{rows.map((row) => renderRow(row))}</ul>
          {group === 'godkann' && proposalCount > proposalsRead && (
            <p className="px-2 py-3">
              <Link href="/pending" className={QUIET_LINK_CLASS}>
                {tGroups('proposals_more', { count: proposalCount - proposalsRead })}
              </Link>
            </p>
          )}
        </section>
      ))}
      {list.onTheWay.length > 0 && (
        <section aria-labelledby="inkorg-grupp-pa_vag">
          <h2 id="inkorg-grupp-pa_vag" className={BAND_CLASS}>
            {/* Folded: nothing here waits for the person. */}
            <button
              type="button"
              aria-expanded={onTheWayOpen}
              onClick={onToggleOnTheWay}
              className="flex w-full items-end gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            >
              <ChevronRightIcon
                aria-hidden="true"
                className={cn('mb-0.5 h-3.5 w-3.5 shrink-0 transition-transform duration-150', onTheWayOpen && 'rotate-90')}
              />
              <span>{groupLabel('pa_vag')}</span>
              <span className="font-normal tabular-nums">{list.onTheWay.length}</span>
            </button>
          </h2>
          {onTheWayOpen && <ul>{list.onTheWay.map((row) => renderRow(row, true))}</ul>}
        </section>
      )}
    </div>
  )
}
