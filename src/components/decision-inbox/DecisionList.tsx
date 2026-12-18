'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CountTile } from '@/components/ui/count-tile'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table-classes'
import {
  BanknotesIcon,
  BookOpenIcon,
  ChevronRightIcon,
  ClipboardDocumentCheckIcon,
  ClockIcon,
  DocumentMagnifyingGlassIcon,
  EnvelopeIcon,
  LinkIcon,
  QuestionMarkCircleIcon,
  type Icon as AppIcon,
} from '@/components/icons'
import { BrandMark, GlyphMark } from '@/components/parties/BrandMark'
import { ROW_CLASS, RowChevron, RowTitle } from '@/components/inkorg/row-parts'
import { toBookAmountLabel, toBookIsMoneyIn } from '@/lib/bookkeeping/to-book'
import { shortDate } from '@/lib/inkorg/dates'
import { OVERDUE_CHIP } from '@/lib/status-display'
import type { NextStepList, NextStepPlace, NextStepRow } from '@/lib/worklist/next-step-list'
import { groupCount } from '@/lib/worklist/decision-inbox'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { useMatchWhat } from './match-words'
import { rowFace, type RowAsk, type RowFaceSources } from './row-face'

/** Each group's verb has its icon: beside the heading, and in the mark of a row that names nobody. */
const GROUP_ICON: Record<NextStepPlace, AppIcon> = {
  svara: QuestionMarkCircleIcon,
  hantera: EnvelopeIcon,
  betala: BanknotesIcon,
  koppla: LinkIcon,
  bokfor: BookOpenIcon,
  hitta: DocumentMagnifyingGlassIcon,
  godkann: ClipboardDocumentCheckIcon,
  pa_vag: ClockIcon,
}

/** Skatteverket's own mark (public/logos), as the skattekonto and Bankrader show it. */
const SKATTEVERKET_LOGO = '/logos/skatteverket_color.svg'

/**
 * A group's heading carries the list's hierarchy: the verb in the strong ink
 * at the view heading's size, its icon and its count, with the air above it
 * and none between it and its rows.
 */
const GROUP_CLASS = 'pt-8 first:pt-2'
const HEADING_CLASS = 'flex min-h-8 items-center gap-2 px-2 pb-2 text-[15px] font-medium leading-[22px]'

/** The id a row's element carries, so the keys can bring it into view. */
export function rowElementId(key: string): string {
  return `inkorg-rad-${key.replace(/[^A-Za-z0-9-]/g, '-')}`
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

/** A row's ask in words: the opened row's main button where the list knows it, else its question. */
function useAskText(): (ask: RowAsk) => string {
  const t = useTranslations('decision_inbox')
  const tInkorg = useTranslations('inkorg')
  const matchWhat = useMatchWhat()
  const locale = useLocale()
  return (ask) => {
    switch (ask.kind) {
      case 'text':
        return ask.text
      case 'document':
        return ask.paidOn ? tInkorg('q_already_paid_on', { date: shortDate(ask.paidOn, locale) }) : tInkorg(`q_${ask.question}`)
      case 'match':
        return t('match_to', { what: matchWhat(ask.suggestion) })
      case 'link_paid':
        return t('link_paid', { voucher: ask.voucher })
      case 'book_payment':
        return t('book_payment')
      case 'book_salary':
        return t('book_salary_period', { period: ask.period })
      case 'skattekonto':
        return t('q_skattekonto')
      case 'missing':
        return tInkorg('q_missing')
      case 'pay':
        return t(ask.overdue ? 'ask_pay_overdue' : 'ask_pay_by', { date: shortDate(ask.dueDate, locale) })
      case 'approve':
        return ask.amount ? t('approve_amount', { amount: formatCurrency(ask.amount.value, ask.amount.currency ?? 'SEK') }) : t('ask_approve')
      case 'task':
        return t('task_meta')
      case 'reading':
        return tInkorg('row_reading')
      case 'expected':
        return t('ask_expected')
    }
  }
}

/**
 * The decision inbox's list: one row per affär under the verb of its next
 * step, most urgent group first, with På väg folded at the foot. A row is
 * Inkommande's row: the counterpart's mark (the verb's icon where the row
 * names nobody), its name over what the opened row asks or its main button
 * does (rowFace), the red Förfallen where it is late, and its amount over its
 * date. A row is a button (the keys move the focus between them, Enter opens
 * one); pressing it opens the row (`onOpen`). Nothing is decided here.
 */
export function DecisionList({
  list,
  faceSources,
  onOpen,
  proposalCount,
  proposalsRead,
  exactCount,
  onPressExact,
  onTheWayOpen,
  onToggleOnTheWay,
}: {
  list: NextStepList
  /** What the rows' faces read: the items, questions and proposals as read. */
  faceSources: RowFaceSources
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
  const tList = useTranslations('to_book_list')
  const groupLabel = useGroupLabel()
  const askText = useAskText()

  const renderRow = (row: NextStepRow, quiet = false) => {
    const face = rowFace(row, faceSources)
    const title = face.title ?? (row.subject.kind === 'task' ? tGroups('hantera_row_unnamed') : tList('unnamed'))
    const Verb = GROUP_ICON[row.place]
    const overdue = row.overdue ? (
      <Badge variant={OVERDUE_CHIP} className="shrink-0">
        {t('overdue')}
      </Badge>
    ) : null
    const date = row.date ? (
      <span className={cn('date-figures whitespace-nowrap text-xs', row.overdue ? 'text-destructive' : 'text-muted-foreground')}>{formatDate(row.date)}</span>
    ) : null
    return (
      <li key={row.key}>
        <button
          type="button"
          id={rowElementId(row.key)}
          data-inbox-row={row.key}
          onClick={() => onOpen(row.key)}
          className={cn(ROW_CLASS, 'grid-cols-[28px_minmax(0,1fr)_auto] sm:grid-cols-[28px_minmax(0,1fr)_auto_7.5rem_1rem]')}
        >
          {face.counterpart?.skatteverket ? (
            // Skatteverket's whole mark, letters and all, as the skattekonto shows it: a crop to the chip would cut them.
            <span aria-hidden="true" className="inline-flex h-7 w-7 flex-none items-center justify-center overflow-hidden rounded-full border border-border bg-white">
              {/* eslint-disable-next-line @next/next/no-img-element -- a small SVG shipped in public/logos; nothing for the optimiser to do */}
              <img src={SKATTEVERKET_LOGO} alt="" width={20} height={20} className="h-5 w-5 object-contain" />
            </span>
          ) : face.counterpart ? (
            <BrandMark name={face.counterpart.name} variant="mark" size={28} logoUrl={face.counterpart.logoUrl} className={quiet ? 'opacity-60' : undefined} />
          ) : (
            <GlyphMark size={28}>
              <Verb aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
            </GlyphMark>
          )}
          <RowTitle name={title} meta={face.ask ? askText(face.ask) : undefined} muted={quiet} />
          {/* The one exception a row shows: late with money left. On a phone it rides under the amount. */}
          <span className="hidden justify-end sm:flex">{overdue}</span>
          <span className="flex flex-col items-end gap-0.5">
            <span
              data-ph-mask=""
              className={cn(
                'whitespace-nowrap font-medium tabular-nums',
                quiet ? 'text-muted-foreground' : toBookIsMoneyIn(face.figure) ? 'text-success' : 'text-strong',
              )}
            >
              {toBookAmountLabel(face.figure)}
            </span>
            <span className="hidden sm:inline">{date}</span>
            <span className="sm:hidden">{overdue ?? date}</span>
          </span>
          <RowChevron />
        </button>
      </li>
    )
  }

  const heading = (place: NextStepPlace, count: number) => {
    const Verb = GROUP_ICON[place]
    return (
      <>
        <Verb aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>{groupLabel(place)}</span>
        <CountTile value={count} />
      </>
    )
  }

  return (
    <div className={cn(LIST_BLEED_CLASS, 'min-w-0')}>
      {list.groups.map(({ group, rows }) => (
        <section key={group} aria-labelledby={`inkorg-grupp-${group}`} className={cn(GROUP_CLASS, 'stagger-enter')}>
          <h2 id={`inkorg-grupp-${group}`} className={cn(HEADING_CLASS, 'text-strong')}>
            {heading(group, groupCount(group, rows.length, proposalCount))}
            {group === 'koppla' && exactCount > 0 && (
              <Button variant="outline" className="ml-auto" onClick={onPressExact}>
                {tGroups('exact_press', { count: exactCount })}
              </Button>
            )}
          </h2>
          <ul className="border-t-hairline">{rows.map((row) => renderRow(row))}</ul>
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
        <section aria-labelledby="inkorg-grupp-pa_vag" className={GROUP_CLASS}>
          <h2 id="inkorg-grupp-pa_vag" className={cn(HEADING_CLASS, 'text-muted-foreground')}>
            {/* Folded, and in the muted ink: nothing here waits for the person. */}
            <button
              type="button"
              aria-expanded={onTheWayOpen}
              onClick={onToggleOnTheWay}
              className="-mx-1 flex items-center gap-2 rounded-md px-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            >
              <ChevronRightIcon
                aria-hidden="true"
                className={cn('h-3.5 w-3.5 shrink-0 transition-transform duration-150', onTheWayOpen && 'rotate-90')}
              />
              {heading('pa_vag', list.onTheWay.length)}
            </button>
          </h2>
          {onTheWayOpen && <ul className="border-t-hairline">{list.onTheWay.map((row) => renderRow(row, true))}</ul>}
        </section>
      )}
    </div>
  )
}
