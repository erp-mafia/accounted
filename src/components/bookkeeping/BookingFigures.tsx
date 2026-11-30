'use client'

import { useState, type FocusEvent } from 'react'
import { useTranslations } from 'next-intl'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { figureForAccount, isBookingFigure, type BookingFigure } from '@/lib/documents/extract/booking-figures'
import type { BookingCheck } from '@/lib/documents/extract/booking-checks'
import { cn, formatAmount, formatDate } from '@/lib/utils'

/**
 * The figures of a booking form tied to the document beside it.
 *
 * The form marks what stands for a figure: a kontering row carries its
 * account (data-kontering-account, KonteringLinesEditor), the date field,
 * the sum and the checks name their figure (data-booking-figure). Pointing
 * at one (the pointer over it, or the focus in it) names the figure, and the
 * viewer marks where the document's record read it (DocumentViewerPane
 * `highlight`).
 */

/** The figure an element in the form stands for, from the nearest mark above it. */
function figureOf(target: EventTarget | null): BookingFigure | null {
  if (!(target instanceof Element)) return null
  const marked = target.closest('[data-booking-figure], [data-kontering-account]')
  if (!marked) return null
  const named = marked.getAttribute('data-booking-figure')
  if (named !== null) return isBookingFigure(named) ? named : null
  return figureForAccount(marked.getAttribute('data-kontering-account'))
}

export interface FigurePointing {
  /** The figure pointed at: the hovered one first, else the focused one. */
  figure: BookingFigure | null
  /** Spread on each part of the screen whose figures point into the document. */
  handlers: {
    onPointerOver: (event: { target: EventTarget | null }) => void
    onPointerLeave: () => void
    onFocus: (event: FocusEvent<HTMLElement>) => void
    onBlur: (event: FocusEvent<HTMLElement>) => void
  }
}

export function useFigurePointing(): FigurePointing {
  const [hovered, setHovered] = useState<BookingFigure | null>(null)
  const [focused, setFocused] = useState<BookingFigure | null>(null)
  return {
    figure: hovered ?? focused,
    handlers: {
      onPointerOver: (event) => setHovered(figureOf(event.target)),
      onPointerLeave: () => setHovered(null),
      onFocus: (event) => setFocused(figureOf(event.target)),
      onBlur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(null)
      },
    },
  }
}

/**
 * One muted line over the booking action: what is about to be booked
 * against the document's record (lib/documents/extract/booking-checks.ts),
 * each check a glyph and a word, or the document's own figure where they
 * differ. Nothing when no check can be made.
 */
export function BookingChecksLine({ checks }: { checks: readonly BookingCheck[] }) {
  const t = useTranslations('booking_screen')
  if (checks.length === 0) return null
  const text = (check: BookingCheck) => {
    if (check.id === 'date') {
      return check.ok ? t('check_date_ok') : t('check_date_off', { date: formatDate(String(check.underlag)) })
    }
    const amount = formatAmount(Number(check.underlag))
    if (check.id === 'vat') return check.ok ? t('check_vat_ok') : t('check_vat_off', { amount })
    return check.ok ? t('check_total_ok') : t('check_total_off', { amount })
  }
  return (
    <div role="group" aria-label={t('checks_label')} className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-xs">
      {checks.map((check) => (
        <span
          key={check.id}
          data-booking-figure={check.id}
          className={cn('inline-flex items-center gap-1.5', check.ok ? 'text-muted-foreground' : 'text-foreground')}
        >
          <StatusGlyph tone={check.ok ? 'ok' : 'warning'} />
          <span className="tabular-nums">{text(check)}</span>
          {check.ok && <span className="sr-only">{t('check_ok_hidden')}</span>}
        </span>
      ))}
    </div>
  )
}
