'use client'

import { useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState } from '@/components/ui/empty-state'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, PlusIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { addDaysIso } from '@/lib/dates/iso'
import { managesByra } from '@/lib/byra/access-model'
import { dayHeading, shortWeekday, weekNumber, weekRange } from '@/lib/byra/tasks/format'
import { formatHours } from '@/lib/byra/time/hours'
import type { ByraTimePageData } from '@/lib/byra/time/load'
import { timeWeekSums, weekDays } from '@/lib/byra/time/week'
import { withoutTime } from '@/lib/byra/time/worked'
import type { TimeEntryRow } from '@/lib/byra/time/write'
import { DAY_BAND_CLASS } from './day-band'
import { TimeEntryDialog } from './time/TimeEntryDialog'
import { TimeEntryList } from './time/TimeEntryList'
import { useLineName } from './time/TimeLineFields'
import { TimeTeamTable } from './time/TimeTeamTable'
import { TimeWeekGrid } from './time/TimeWeekGrid'
import { useTimeRegister } from './time/use-time-register'
import { WorkWithoutTime, type WorkedDraft } from './time/WorkWithoutTime'

type View = 'week' | 'list' | 'team'

/**
 * Tid in the byrå cockpit: the person's week as a grid to type in, the same
 * hours one by one, and for who runs the firm one sum per person. On a phone
 * the week is a row of days and the chosen day's hours.
 */
export default function ByraTimeView({ data }: { data: ByraTimePageData }) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [navigating, startNavigation] = useTransition()
  const register = useTimeRegister(data)
  const nameOf = useLineName()
  // The grid is for a wide window (md); a phone logs an entry at a time.
  const gridFits = useMediaQuery('(min-width: 48rem)')

  const asked = searchParams.get('view')
  const view: View = asked === 'list' ? 'list' : asked === 'team' && data.people ? 'team' : 'week'
  const [day, setDay] = useState(data.isCurrentWeek ? data.today : data.weekStart)
  // The empty week's "Lägg till rad" opens the grid with the fields showing.
  const [gridAsked, setGridAsked] = useState(false)
  const [lockRefusal, setLockRefusal] = useState<string | null>(null)
  const [locking, setLocking] = useState(false)
  // Each open of the dialog is a session: a save that ends after its dialog was closed never closes the next one.
  const [dialog, setDialog] = useState<{ open: boolean; session: number; entry?: TimeEntryRow; start?: { draft: WorkedDraft; hours: string }; date: string }>({ open: false, session: 0, date: day })
  const currentSession = useRef(0)

  const { entries } = register
  const locked = data.lockedAt !== null
  const sums = timeWeekSums(entries, data.weekStart)
  const days = weekDays(data.weekStart)
  const ofDay = (date: string) => entries.filter((entry) => entry.worked_on === date)
  const daysWithHours = days.filter((date) => ofDay(date).length > 0)
  const canWrite = data.available && !locked
  const emptyWeek = data.available && view === 'week' && !gridAsked && entries.length === 0 && (locked || data.carried.length === 0)

  const hrefWith = (key: string, value: string | null) => {
    const params = new URLSearchParams(searchParams.toString())
    if (value === null) params.delete(key)
    else params.set(key, value)
    const query = params.toString()
    return query ? `${pathname}?${query}` : pathname
  }
  // The view lives in the page, without a server round trip; a week is read.
  const setView = (next: View) => window.history.replaceState(null, '', hrefWith('view', next === 'week' ? null : next))
  const goToWeek = (weekStart: string | null) => startNavigation(() => router.push(hrefWith('week', weekStart), { scroll: false }))

  const openDialog = (entry?: TimeEntryRow, start?: { draft: WorkedDraft; hours: string }) => {
    currentSession.current += 1
    setDialog({ open: true, session: currentSession.current, entry, start, date: entry?.worked_on ?? day })
  }

  /** Removes an entry once the person has said yes; a refusal is shown in the question itself. False when they kept it. */
  const removeConfirmed = (entry: TimeEntryRow) =>
    confirm(
      {
        title: t('remove_title'),
        description: t('remove_description', { hours: formatHours(entry.hours, locale), line: nameOf(entry), day: dayHeading(entry.worked_on, locale) }),
        confirmLabel: t('remove_confirm'),
      },
      async () => (await register.remove(entry.id)) ?? undefined,
    )

  async function lockOwnWeek() {
    setLocking(true)
    setLockRefusal(await register.lockWeek(!locked))
    setLocking(false)
  }

  const list = (rows: TimeEntryRow[]) => (
    <TimeEntryList entries={rows} locked={!canWrite} onEdit={openDialog} onRemove={(entry) => void removeConfirmed(entry)} />
  )

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        help={<HelpPopover>{data.people ? t('help_team') : t('help')}</HelpPopover>}
        action={
          <>
            {data.available && managesByra(data.role) && (
              <Button size="toolbar" variant="outline" asChild>
                <Link href="/byra/time/invoicing">{t('invoice_time')}</Link>
              </Button>
            )}
            {/* An empty week holds the one Logga tid itself, and a locked week takes no hours until it is opened. */}
            {!emptyWeek && !locked && (
              <Button size="toolbar" onClick={() => openDialog()} disabled={!data.available}>
                <PlusIcon className="h-4 w-4" aria-hidden="true" />
                {t('log_time')}
              </Button>
            )}
          </>
        }
      />

      {!data.available && <AttnLine>{t('unavailable')}</AttnLine>}

      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<View>
          value={view}
          onChange={setView}
          options={[
            { value: 'week', label: t('view_week') },
            { value: 'list', label: t('view_list') },
            ...(data.people ? [{ value: 'team' as const, label: t('view_team') }] : []),
          ]}
          aria-label={t('view_label')}
        />
        <div className="flex items-center gap-1">
          <Button size="icon-toolbar" variant="ghost" aria-label={t('prev_week')} onClick={() => goToWeek(addDaysIso(data.weekStart, -7))}>
            <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
          <span className="whitespace-nowrap px-1 text-sm tabular-nums">
            <span className="font-medium text-foreground">{t('week_label', { week: weekNumber(data.weekLabel) })}</span>
            <span className="hidden text-muted-foreground sm:inline"> · {weekRange(data.weekStart, data.weekEnd, locale)}</span>
          </span>
          <Button size="icon-toolbar" variant="ghost" aria-label={t('next_week')} onClick={() => goToWeek(addDaysIso(data.weekStart, 7))}>
            <ChevronRightIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
          {!data.isCurrentWeek && (
            <Button size="toolbar" variant="outline" onClick={() => goToWeek(null)}>
              {t('this_week')}
            </Button>
          )}
        </div>
      </div>

      <div className={cn('space-y-6 transition-opacity duration-150', navigating && 'opacity-60')}>
        {view === 'team' && data.people ? (
          <TimeTeamTable people={data.people} currentUserId={data.userId} onLock={(userId, lock) => register.lockWeek(lock, userId)} />
        ) : emptyWeek ? (
          <EmptyState
            icon={ClockIcon}
            title={locked ? t('empty_locked_title') : t('empty_title')}
            description={locked ? undefined : gridFits ? t('empty_description') : t('empty_description_phone')}
            actionLabel={locked ? undefined : t('log_time')}
            onAction={locked ? undefined : () => openDialog()}
            secondaryActionLabel={locked || !gridFits ? undefined : t('add_line')}
            onSecondaryAction={locked || !gridFits ? undefined : () => setGridAsked(true)}
          />
        ) : view === 'week' ? (
          <>
            <div className="hidden md:block">
              <TimeWeekGrid
                data={data}
                entries={entries}
                sums={sums}
                register={register}
                // Emptying a cell takes its hours away at once; a note goes with them, so that asks first.
                onRemove={async (entry) => {
                  if (!entry.note) return register.remove(entry.id)
                  await removeConfirmed(entry)
                  return null
                }}
                onOpenList={() => setView('list')}
                startAdding={gridAsked}
              />
            </div>
            <div className="space-y-4 md:hidden">
              <div className="grid grid-cols-7 gap-1" role="group" aria-label={t('days_label')}>
                {days.map((date, i) => (
                  <button
                    key={date}
                    type="button"
                    aria-pressed={date === day}
                    aria-label={t('day_label', { day: dayHeading(date, locale), hours: formatHours(sums.days[i]!, locale) })}
                    onClick={() => setDay(date)}
                    className={cn(
                      'flex min-h-14 flex-col items-center justify-center rounded-lg text-xs text-muted-foreground transition-colors duration-150',
                      date === day ? 'bg-secondary text-foreground' : 'hover:bg-secondary/35',
                    )}
                  >
                    <span className={cn(date === data.today && 'font-medium text-foreground')}>{shortWeekday(date, locale)}</span>
                    <span className="text-sm font-medium tabular-nums text-foreground">{sums.days[i]! > 0 ? formatHours(sums.days[i]!, locale) : '·'}</span>
                  </button>
                ))}
              </div>
              <section className={LIST_BLEED_CLASS}>
                <h2 className={DAY_BAND_CLASS}>{dayHeading(day, locale)}</h2>
                {ofDay(day).length > 0 ? list(ofDay(day)) : <p className="px-2 py-3 text-sm text-muted-foreground">{t('empty_day')}</p>}
              </section>
            </div>
          </>
        ) : daysWithHours.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('empty_list')}</p>
        ) : (
          <div className={LIST_BLEED_CLASS}>
            {daysWithHours.map((date) => (
              <section key={date}>
                <h2 className={DAY_BAND_CLASS}>
                  <span className="flex-1">{dayHeading(date, locale)}</span>
                  <span className="tabular-nums">{t('hours_short', { hours: formatHours(sums.days[days.indexOf(date)]!, locale) })}</span>
                </h2>
                {list(ofDay(date))}
              </section>
            ))}
          </div>
        )}

        {canWrite && (
          <WorkWithoutTime
            hidden={view === 'team'}
            days={data.worked && withoutTime(data.worked, entries)}
            register={register}
            onOpen={(draft, hours) => openDialog(undefined, { draft, hours })}
          />
        )}

        {view !== 'team' && data.available && !emptyWeek && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              {sums.share === null
                ? t('summary_none')
                : t('summary_billed', { billable: formatHours(sums.billable, locale), worked: formatHours(sums.worked, locale), share: sums.share })}
              {sums.absence > 0 && ` · ${t('summary_absence', { hours: formatHours(sums.absence, locale) })}`}
            </p>
            <div className="flex items-center gap-3">
              <span className="text-xs text-muted-foreground" aria-live="polite">
                {lockRefusal ? <span className="text-destructive">{lockRefusal}</span> : locked ? t('locked') : register.saving ? t('saving') : t('saves_itself')}
              </span>
              <Button size="toolbar" variant="outline" loading={locking} onClick={() => void lockOwnWeek()}>
                {locked ? t('unlock_week') : t('lock_week')}
              </Button>
            </div>
          </div>
        )}
      </div>

      <TimeEntryDialog
        open={dialog.open}
        onOpenChange={(open) => setDialog((prev) => ({ ...prev, open }))}
        session={dialog.session}
        entry={dialog.entry}
        start={dialog.start}
        date={dialog.date}
        clients={data.clients}
        usedActivities={data.usedActivities}
        register={register}
        onSaved={(message, session) => {
          toast({ title: message })
          if (session === currentSession.current) setDialog((prev) => ({ ...prev, open: false }))
        }}
      />
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
