'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Deadline } from '@/types'
import { cn, formatDate } from '@/lib/utils'
import { isDeadlineOverdue, parseDate, startOfDay } from '@/lib/calendar/utils'
import { HOVER_REVEAL_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import {
  BuildingLibraryIcon,
  CalendarDaysIcon,
  CheckIcon,
  DocumentTextIcon,
  PencilIcon,
  TruckIcon,
} from '@/components/icons'

interface DeadlineRowProps {
  deadline: Deadline
  /** The day Skatteverket booked the deadline's declaration, when it has. */
  bookedOn?: string
  /** Row click: open the edit dialog. */
  onEdit?: (deadline: Deadline) => void
  /** "Markera klar" (or un-done): the list confirms before toggling. */
  onRequestToggle: (deadline: Deadline) => void
  /** "Markera som inlämnad", offered when Skatteverket has booked the declaration. */
  onMarkFiled?: (deadline: Deadline, bookedOn: string) => Promise<void>
  /** Why the row's last action failed, said under its text (RowFailure). */
  failure?: string | null
}

function daysFromToday(dateStr: string): number {
  const today = startOfDay(new Date())
  const target = parseDate(dateStr)
  return Math.round((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))
}

const TYPE_ICONS: Record<Deadline['deadline_type'], typeof CalendarDaysIcon> = {
  tax: BuildingLibraryIcon,
  invoicing: DocumentTextIcon,
  delivery: TruckIcon,
  report: DocumentTextIcon,
  other: CalendarDaysIcon,
}

// Statutory deadlines carry the receiving authority's mark: Bolagsverket for
// the company-law dates, Skatteverket for everything tax-shaped. Non-system
// deadlines keep the neutral type icons.
const BOLAGSVERKET_TYPES = new Set([
  'arsredovisning',
  'arsstamma',
  'arsredovisning_ekonomisk_forening',
  'foreningsstamma',
])

export function deadlineAuthorityLogo(deadline: Deadline): { src: string; alt: string } | null {
  if (deadline.tax_deadline_type) {
    return BOLAGSVERKET_TYPES.has(deadline.tax_deadline_type)
      ? { src: '/logos/bolagsverket.jpg', alt: 'Bolagsverket' }
      : { src: '/logos/skatteverket_color.svg', alt: 'Skatteverket' }
  }
  // Manual deadlines (including user-created tax-category ones) keep the
  // neutral type icons: the authority crest is reserved for statutory dates
  // the system generated from the tax settings.
  return null
}

/** The shared 28px round mark: authority logo on white, or a muted type icon. */
export function DeadlineMark({
  deadline,
  completed = false,
}: {
  deadline: Deadline
  completed?: boolean
}) {
  const logo = deadlineAuthorityLogo(deadline)
  if (completed) {
    return (
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground">
        <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    )
  }
  if (logo) {
    // Deliberately white in both themes: the authority marks are badges, not
    // chrome, and their brand colors need a white ground.
    return (
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-white">
        <img src={logo.src} alt={logo.alt} className="h-4 w-4 object-contain" />
      </span>
    )
  }
  const Icon = TYPE_ICONS[deadline.deadline_type] ?? CalendarDaysIcon
  return (
    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground">
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
    </span>
  )
}

const SWEDISH_MONTHS_SHORT = [
  'jan', 'feb', 'mar', 'apr', 'maj', 'jun',
  'jul', 'aug', 'sep', 'okt', 'nov', 'dec',
]

export function deadlineDateLabel(dateStr: string): string {
  const date = parseDate(dateStr)
  return `${date.getDate()} ${SWEDISH_MONTHS_SHORT[date.getMonth()]}`
}

/** How far off the date is, said for a passed date and the coming two weeks; null further out. */
export function deadlineRelativeLabel(dateStr: string, t: ReturnType<typeof useTranslations<'deadlines'>>): string | null {
  const diff = daysFromToday(dateStr)
  if (diff === 0) return t('rel_today')
  if (diff === 1) return t('rel_tomorrow')
  if (diff < 0) return t('rel_days_ago', { count: Math.abs(diff) })
  return diff <= 14 ? t('rel_in_days', { count: diff }) : null
}

/**
 * One deadline as a concept thread row (scene 17): icon circle, "12 aug ·
 * Title" line with the relative date, time and customer as a muted suffix on
 * the same line (convention 4), quiet hover actions. Rows are borderless; the
 * section headers carry the structure. A declaration Skatteverket has booked
 * says so in place of how late it is, and its one press is always in view.
 */
export function DeadlineRow({ deadline, bookedOn, onEdit, onRequestToggle, onMarkFiled, failure = null }: DeadlineRowProps) {
  const t = useTranslations('deadlines')
  const { canWrite, lockedTitle } = useViewerLock()
  const [marking, setMarking] = useState(false)
  const overdue = isDeadlineOverdue(deadline) && !bookedOn
  const completed = deadline.is_completed

  const relative = completed
    ? null
    : bookedOn
      ? t(deadline.tax_deadline_type === 'arbetsgivardeklaration' ? 'booked_agi' : 'booked_vat', { date: formatDate(bookedOn) })
      : deadlineRelativeLabel(deadline.due_date, t)

  const subParts = [
    relative,
    deadline.due_time ? `kl ${deadline.due_time.slice(0, 5)}` : null,
    deadline.customer?.name ?? null,
  ].filter(Boolean) as string[]

  return (
    <div
      onClick={() => onEdit?.(deadline)}
      className={cn(
        'group flex items-start gap-3 rounded-sm py-3 -mx-2 px-2 transition-colors duration-150',
        onEdit && 'cursor-pointer hover:bg-secondary/35',
        completed && 'opacity-60',
      )}
    >
      <DeadlineMark deadline={deadline} completed={completed} />

      <div className="min-w-0 flex-1">
        <p className={cn('text-sm leading-6', completed && 'line-through text-muted-foreground')}>
          <span className="tabular-nums text-muted-foreground">
            {deadlineDateLabel(deadline.due_date)}
          </span>
          <span className="text-muted-foreground"> · </span>
          <span>{deadline.title}</span>
          {subParts.length > 0 && (
            <span
              className={cn(
                'text-xs',
                overdue && !completed ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              <span className="text-muted-foreground"> · </span>
              {subParts.join(' · ')}
            </span>
          )}
        </p>
        {deadline.source_document_id && deadline.source_document?.file_name && (
          <a
            href={`/api/documents/${deadline.source_document_id}/inline`}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={cn(QUIET_LINK_CLASS, 'text-xs')}
          >
            {t('source_document', { name: deadline.source_document.file_name })}
          </a>
        )}
        <RowFailure className="mt-1">{failure}</RowFailure>
      </div>

      <div className="flex shrink-0 items-center gap-3 pt-1">
        {completed ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onRequestToggle(deadline)
            }}
            disabled={!canWrite}
            title={lockedTitle}
            className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}
          >
            {t('mark_not_done')}
          </button>
        ) : bookedOn && onMarkFiled ? (
          <Button
            type="button"
            variant="outline"
            className="-my-1"
            disabled={!canWrite}
            title={lockedTitle}
            loading={marking}
            onClick={(e) => {
              e.stopPropagation()
              setMarking(true)
              void onMarkFiled(deadline, bookedOn).finally(() => setMarking(false))
            }}
          >
            {t('mark_filed')}
          </Button>
        ) : (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onRequestToggle(deadline)
            }}
            disabled={!canWrite}
            title={lockedTitle}
            className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}
          >
            {t('group_mark_done')}
          </button>
        )}
        {/* The row opens the edit dialog on a click; the pencil says so on
            hover, and is the way in for the keyboard (focus shows it) and
            for touch (always shown there). */}
        {onEdit && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn('-my-1 text-muted-foreground hover:text-foreground', HOVER_REVEAL_CLASS)}
            aria-label={t('edit_named', { title: deadline.title })}
            onClick={(e) => {
              e.stopPropagation()
              onEdit(deadline)
            }}
          >
            <PencilIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  )
}
