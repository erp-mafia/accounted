'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/utils'
import { dayKindOf } from './need-model'

/**
 * The parts of Gjort's list: a log a day at a time, newest first, under a
 * Tid / Vad head. The decided proposals (HemDone) and everything handled
 * (HemGjort) list their rows in it.
 */

/** The calendar day of a moment where the browser is, yyyy-MM-dd. */
export const dayOf = (iso: string | Date) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** The time of day of a moment, "14:02". */
export const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })

/** The list while it loads: rows in the list's shape. */
export function DoneSkeleton() {
  return (
    <LateReveal>
      <div className="-mx-2" aria-busy="true">
        {[1, 2, 3, 4, 5, 6].map((i) => (
          <div key={i} className="flex h-11 items-center gap-4 border-b-hairline px-2">
            <Skeleton className="h-4 w-10" />
            <Skeleton className="h-4 w-72" />
          </div>
        ))}
      </div>
    </LateReveal>
  )
}

export type DoneLoad<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; value: T; today: string }

/**
 * Loads the list once, and again on retry; today's day is fixed when it
 * lands, so the day headings do not move under a reader. `load` must be
 * stable (a module-level function).
 */
export function useDoneLoad<T>(load: () => Promise<T>): { state: DoneLoad<T>; retry: () => void } {
  const [state, setState] = useState<DoneLoad<T>>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    load()
      .then((value) => {
        if (live) setState({ status: 'ready', value, today: dayOf(new Date()) })
      })
      .catch(() => {
        if (live) setState({ status: 'error' })
      })
    return () => {
      live = false
    }
  }, [load, attempt])
  const retry = useCallback(() => {
    setState({ status: 'loading' })
    setAttempt((n) => n + 1)
  }, [])
  return { state, retry }
}

/** The list while it loads, or the line that says it could not, with Försök igen. */
export function DoneNotReady({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const t = useTranslations('hem')
  return failed ? <LoadError title={t('done_load_failed')} onRetry={onRetry} /> : <DoneSkeleton />
}

/** The list's headline (the top bar holds the page's h1), and the way to Att godkänna, where the proposals keep their Historik. */
export function DoneHeadline({ children }: { children: ReactNode }) {
  const t = useTranslations('hem')
  return (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-1">
      <h2 className="min-w-0 flex-1 basis-64 text-xl text-strong">{children}</h2>
      <Link href="/pending" className="inline-flex min-h-7 items-center text-xs text-foreground underline underline-offset-[3px] pointer-coarse:min-h-10">
        {t('done_open_rutin')}
      </Link>
    </div>
  )
}

/** A decided proposal's outcome: approved is the normal one and reads as plain text; anything else is the exception and gets the chip. */
export function ProposalDecision({ status }: { status: string }) {
  const tPending = useTranslations('pending')
  if (status === 'committed') return <span className="shrink-0 text-xs text-muted-foreground">{tPending('badge_approved')}</span>
  return (
    <Badge variant={status === 'failed_partial' ? 'warning' : 'secondary'} className="shrink-0 font-normal">
      {status === 'rejected'
        ? tPending('badge_rejected')
        : status === 'failed_partial'
          ? tPending('badge_failed_partial')
          : tPending('badge_unknown')}
    </Badge>
  )
}

/**
 * A day heading's words for a day (yyyy-MM-dd) seen from `today`: today and
 * yesterday in words, a day of this year by its weekday, an older one by its
 * date. Gjort's days and an Arkiv folder's added days read the same.
 */
export function useDayHeading(today: string): (day: string) => string {
  const t = useTranslations('hem')
  const locale = useLocale()
  return (day: string): string => {
    if (day.slice(0, 4) !== today.slice(0, 4)) return formatDate(day)
    const [y, m, d] = day.split('-').map(Number)
    const long = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'sv-SE', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(y, m - 1, d))
    const kind = dayKindOf(day, today)
    if (kind === 'today') return t('done_day_today', { date: long })
    if (kind === 'yesterday') return t('done_day_yesterday', { date: long })
    return long.charAt(0).toLocaleUpperCase(locale === 'en' ? 'en-GB' : 'sv-SE') + long.slice(1)
  }
}

/** The rows under their day headings, each row an `<li>` from renderRow. */
export function DoneDays<R>({
  rows,
  when,
  today,
  renderRow,
}: {
  rows: readonly R[]
  when: (row: R) => string
  /** Today's day (dayOf), fixed when the list loaded. */
  today: string
  renderRow: (row: R) => ReactNode
}) {
  const t = useTranslations('hem')
  const dayHeading = useDayHeading(today)
  const days: Array<{ day: string; rows: R[] }> = []
  for (const row of rows) {
    const day = dayOf(when(row))
    const last = days[days.length - 1]
    if (last && last.day === day) last.rows.push(row)
    else days.push({ day, rows: [row] })
  }
  return (
    <div className="stagger-enter -mx-2">
      <div className="flex h-8 items-center gap-3 border-b-hairline px-2 text-xs font-medium text-muted-foreground" aria-hidden>
        <span className="w-12 shrink-0">{t('col_time')}</span>
        <span className="min-w-0 flex-1">{t('col_what')}</span>
      </div>
      {days.map(({ day, rows: dayRows }) => (
        <section key={day} aria-labelledby={`done-day-${day}`}>
          <h3 id={`done-day-${day}`} className="flex items-end gap-2 border-b-hairline px-2 pb-1.5 pt-4 text-xs font-medium text-muted-foreground">
            {dayHeading(day)}
            <span className="font-normal tabular-nums">{dayRows.length}</span>
          </h3>
          <ul>{dayRows.map(renderRow)}</ul>
        </section>
      ))}
    </div>
  )
}
