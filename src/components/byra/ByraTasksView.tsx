'use client'

import { useMemo, useRef, useState, useTransition } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ContextPicker } from '@/components/common/ContextPicker'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyByraClients, EmptyState } from '@/components/ui/empty-state'
import { HOVER_REVEAL_CLASS, LIST_BLEED_CLASS } from '@/components/ui/dry-table'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { ChevronLeftIcon, ChevronRightIcon, ClipboardDocumentCheckIcon, PencilIcon, PlusIcon, TrashIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { addDaysIso } from '@/lib/dates/iso'
import { dayHeading, monthName, shortMonthName, weekNumber, weekRange, weekdayName } from '@/lib/byra/tasks/format'
import { quarterlyMonths } from '@/lib/byra/tasks/schedule'
import { filterWeekByOwner, matchesOwner, weekCounts, withTicks, type OwnerFilter, type TaskOccurrence } from '@/lib/byra/tasks/week'
import type { ByraTaskRuleView, ByraTasksPageData } from '@/lib/byra/tasks/load'
import { DAY_BAND_CLASS } from './day-band'
import { TaskRow } from './TaskRow'
import { TaskRuleDialog } from './TaskRuleDialog'
import { TaskTimeAsk } from './TaskTimeAsk'
import { lineKey } from '@/lib/byra/time/week'

type View = 'week' | 'rules'

/** A tick made on this page: what it set, and whether it is still being saved. */
type PageTick = { done: TaskOccurrence['done']; saving: boolean }

/**
 * Uppgifter in the byrå cockpit (#4152): the week's recurring tasks across the
 * clients by day, the ones left undone in earlier weeks as late, a filter per
 * owner, and the recurring tasks themselves. Ticking is shown at once and
 * kept on the server; a change to a rule reloads the page's data.
 */
export default function ByraTasksView({
  data,
  lastHours,
}: {
  data: ByraTasksPageData
  /** How long the person's client work took last time; null for one who does not register time, who is not asked. */
  lastHours: Record<string, number> | null
}) {
  const t = useTranslations('byra_tasks')
  const locale = useLocale()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [navigating, startNavigation] = useTransition()

  // The view and the owner filter are the URL's (also after Back and Forward); a person no longer in the team reads as everyone.
  const view: View = searchParams.get('view') === 'rules' ? 'rules' : 'week'
  const asked = searchParams.get('person')
  const owner = asked && (asked === 'none' || data.members.some((m) => m.userId === asked)) ? asked : 'all'
  // Open apart from the rule shown, so a closing edit dialog keeps its rule until it has faded out. Each open is
  // a session: a save that ends after its dialog was closed (and maybe opened again) never closes the new one.
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogRule, setDialogRule] = useState<ByraTaskRuleView | undefined>(undefined)
  const [dialogSession, setDialogSession] = useState(0)
  const currentSession = useRef(0)
  // Ticks made on this page, laid over the data until a read has them: one still saving stays over every read
  // (it may have started before the save), one saved gives way to the next read, which has the last word (a
  // colleague may have changed it since). Each saved tick asks for that read.
  const [pageTicks, setPageTicks] = useState<ReadonlyMap<string, PageTick>>(() => new Map())
  const [readOf, setReadOf] = useState(data)
  if (readOf !== data) {
    setReadOf(data)
    setPageTicks((prev) => new Map([...prev].filter(([, tick]) => tick.saving)))
  }
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  // The task just ticked, which asks how long it took, and the hours registered from here: a task ticked again is not asked twice.
  const [asking, setAsking] = useState<string | null>(null)
  const [logged, setLogged] = useState<ReadonlyMap<string, number>>(new Map())

  const rulesById = useMemo(() => new Map(data.rules.map((r) => [r.id, r])), [data.rules])
  // The clients whose tasks this person can tick and change; a viewer membership only reads.
  const writable = useMemo(
    () => new Set(data.members.find((m) => m.userId === data.userId)?.companyIds ?? []),
    [data.members, data.userId],
  )
  const nameOf = (userId: string | null | undefined) => (userId ? data.names[userId] ?? null : null)
  const openDialog = (rule?: ByraTaskRuleView) => {
    currentSession.current += 1
    setDialogSession(currentSession.current)
    setDialogRule(rule)
    setDialogOpen(true)
  }
  const filter: OwnerFilter = owner === 'all' ? { kind: 'all' } : owner === 'none' ? { kind: 'none' } : { kind: 'person', userId: owner }
  const ticks = new Map([...pageTicks].map(([key, tick]) => [key, tick.done]))
  const week = filterWeekByOwner(withTicks(data.week, ticks, data.today), filter)
  const counts = weekCounts(week)
  const rules = data.rules.filter((rule) => matchesOwner(rule.ownerId, filter))
  const daysWithTasks = week.days.filter((day) => day.tasks.length > 0)

  /** This page's URL with one search param set, or left out for null. */
  const hrefWith = (key: string, value: string | null) => {
    const params = new URLSearchParams(searchParams.toString())
    if (value === null) params.delete(key)
    else params.set(key, value)
    const query = params.toString()
    return query ? `${pathname}?${query}` : pathname
  }

  /** The URL without a server round trip: the view and the owner live in the page. */
  const replaceParam = (key: string, value: string | null) => window.history.replaceState(null, '', hrefWith(key, value))

  const goToWeek = (weekStart: string | null) =>
    startNavigation(() => router.push(hrefWith('week', weekStart), { scroll: false }))

  const scheduleOf = (rule: ByraTaskRuleView | undefined): string | null => {
    if (!rule) return null
    const day = rule.month_day ?? 0
    if (rule.cadence === 'weekly' && rule.weekday) return t('schedule_weekly', { weekday: weekdayName(rule.weekday, locale) })
    if (rule.cadence === 'quarterly' && rule.month) {
      return t('schedule_quarterly', { day, months: quarterlyMonths(rule.month).map((m) => shortMonthName(m, locale)).join(', ') })
    }
    if (rule.cadence === 'yearly' && rule.month) return t('schedule_yearly', { day, month: monthName(rule.month, locale) })
    return t('schedule_monthly', { day })
  }

  const showError = (json: unknown) =>
    toast({ title: getErrorMessage(json, { locale: locale as ErrorLocale, fallback: t('error_toast') }), variant: 'destructive' })

  /** Lays a tick over the data, or takes it away again (undefined). */
  const setPageTick = (key: string, tick: PageTick | undefined) =>
    setPageTicks((prev) => {
      const next = new Map(prev)
      if (tick) next.set(key, tick)
      else next.delete(key)
      return next
    })

  async function toggle(task: TaskOccurrence, done: boolean) {
    const before = pageTicks.get(task.key)
    setPageTick(task.key, { done: done ? { byId: data.userId, at: new Date().toISOString() } : null, saving: true })
    setBusy((prev) => new Set(prev).add(task.key))
    setAsking(done && lastHours ? task.key : null)
    try {
      const response = await fetch(`/api/byra/tasks/rules/${task.ruleId}/done/${task.dueDate}`, { method: done ? 'PUT' : 'DELETE' })
      const json = (await response.json().catch(() => null)) as { data?: { done: { done_by: string | null; done_at: string } | null } } | null
      if (!response.ok) {
        setPageTick(task.key, before)
        setAsking(null)
        showError(json)
        return
      }
      const saved = json?.data?.done
      setPageTick(task.key, { done: saved ? { byId: saved.done_by, at: saved.done_at } : null, saving: false })
      router.refresh()
    } catch {
      setPageTick(task.key, before)
      setAsking(null)
      showError(null)
    } finally {
      setBusy((prev) => {
        const next = new Set(prev)
        next.delete(task.key)
        return next
      })
    }
  }

  function remove(rule: ByraTaskRuleView) {
    void confirm(
      {
        title: t('remove_title'),
        description: t('remove_description', { title: rule.title, client: rule.companyName }),
        confirmLabel: t('remove_confirm'),
      },
      async () => {
        const response = await fetch(`/api/byra/tasks/rules/${rule.id}`, { method: 'DELETE' })
        if (!response.ok) {
          showError(await response.json().catch(() => null))
          throw new Error('remove refused')
        }
        toast({ title: t('removed_toast') })
        router.refresh()
      },
    )
  }

  const ownerItems = [
    { id: 'all', label: t('owner_all') },
    ...data.members.map((m) => ({ id: m.userId, label: m.userId === data.userId ? t('owner_you', { name: m.name }) : m.name })),
    { id: 'none', label: t('owner_none') },
  ]
  const ownerLabel = ownerItems.find((item) => item.id === owner)?.label ?? t('owner_all')
  const canCreate = data.available && writable.size > 0
  const noRulesAtAll = data.available && data.rules.length === 0 && data.week.late.length === 0 && data.week.days.every((d) => d.tasks.length === 0)

  // With no task yet the empty page holds the one Ny uppgift; the header's comes with the first.
  const header = (
    <PageHeader
      title={t('title')}
      help={<HelpPopover>{t('help')}</HelpPopover>}
      action={
        noRulesAtAll ? undefined : (
          <Button size="toolbar" onClick={() => openDialog()} disabled={!canCreate}>
            <PlusIcon className="h-4 w-4" aria-hidden="true" />
            {t('new_task')}
          </Button>
        )
      }
    />
  )

  if (data.clients.length === 0) {
    return (
      <div className="space-y-8">
        {header}
        <EmptyByraClients canCreate={data.role === 'owner' || data.role === 'admin'} description={t('no_clients')} />
      </div>
    )
  }

  const rowProps = (task: TaskOccurrence) => {
    const rule = rulesById.get(task.ruleId)
    return {
      task,
      today: data.today,
      ownerName: nameOf(task.ownerId),
      doneByName: nameOf(task.done?.byId),
      schedule: scheduleOf(rule),
      canWrite: writable.has(task.companyId),
      busy: busy.has(task.key),
      onToggle: toggle,
      onEdit: rule ? () => openDialog(rule) : null,
      onRemove: rule ? () => remove(rule) : null,
      children: asking === task.key && (
        <TaskTimeAsk
          task={task}
          last={lastHours?.[lineKey({ kind: 'client', company_id: task.companyId, client_name: null, activity: task.title })] ?? null}
          logged={logged.get(task.key) ?? null}
          onLogged={(hours) => setLogged((prev) => new Map(prev).set(task.key, hours))}
          onSkip={() => setAsking(null)}
        />
      ),
    }
  }

  return (
    <div className="space-y-8">
      {header}

      {!data.available && <AttnLine>{t('unavailable')}</AttnLine>}

      {noRulesAtAll ? (
        <EmptyState
          icon={ClipboardDocumentCheckIcon}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={canCreate ? t('new_task') : undefined}
          onAction={canCreate ? () => openDialog() : undefined}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<View>
              value={view}
              onChange={(next) => replaceParam('view', next === 'rules' ? 'rules' : null)}
              options={[
                { value: 'week', label: t('view_week') },
                { value: 'rules', label: t('view_rules'), count: data.rules.length },
              ]}
              aria-label={t('view_label')}
            />
            {view === 'week' && (
              <div className="flex items-center gap-1">
                <Button size="icon-toolbar" variant="ghost" aria-label={t('prev_week')} onClick={() => goToWeek(addDaysIso(week.weekStart, -7))}>
                  <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
                </Button>
                <span className="whitespace-nowrap px-1 text-sm tabular-nums">
                  <span className="font-medium text-foreground">{t('week_label', { week: weekNumber(week.weekLabel) })}</span>
                  <span className="hidden text-muted-foreground sm:inline"> · {weekRange(week.weekStart, week.weekEnd, locale)}</span>
                </span>
                <Button size="icon-toolbar" variant="ghost" aria-label={t('next_week')} onClick={() => goToWeek(addDaysIso(week.weekStart, 7))}>
                  <ChevronRightIcon className="h-4 w-4" aria-hidden="true" />
                </Button>
                {!week.isCurrentWeek && (
                  <Button size="toolbar" variant="outline" onClick={() => goToWeek(null)}>
                    {t('this_week')}
                  </Button>
                )}
              </div>
            )}
            <div className="ml-auto">
              <ContextPicker
                items={ownerItems}
                value={owner}
                onChange={(id) => replaceParam('person', id === 'all' ? null : id)}
                triggerLabel={ownerLabel}
                ariaLabel={t('owner_picker')}
              />
            </div>
          </div>

          {view === 'week' ? (
            <div className={cn('space-y-4 transition-opacity duration-150', navigating && 'opacity-60')}>
              <p className="text-sm text-muted-foreground">
                <span className="font-medium text-strong">{t('summary_tasks', { count: counts.tasks })}</span>
                {' · '}
                {t('summary_done', { count: counts.done })}
                {' · '}
                <span className={cn(counts.late > 0 && 'text-attn')}>{t('summary_late', { count: counts.late })}</span>
              </p>

              <div className={LIST_BLEED_CLASS}>
                {week.late.length > 0 && (
                  <section>
                    <h2 className={DAY_BAND_CLASS}>{t('late_title')}</h2>
                    <ul className="stagger-enter">
                      {week.late.map((task) => (
                        <TaskRow key={task.key} {...rowProps(task)} showDate />
                      ))}
                    </ul>
                  </section>
                )}

                {daysWithTasks.map((day) => (
                  <section key={day.date}>
                    <h2 className={DAY_BAND_CLASS}>
                      <span>
                        {dayHeading(day.date, locale)}
                        {day.date === data.today && <span className="text-foreground"> · {t('today')}</span>}
                      </span>
                    </h2>
                    <ul className="stagger-enter">
                      {day.tasks.map((task) => (
                        <TaskRow key={task.key} {...rowProps(task)} />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>

              {daysWithTasks.length === 0 && week.late.length === 0 && (
                <p className="text-sm text-muted-foreground">{filter.kind === 'all' ? t('empty_week') : t('empty_filtered')}</p>
              )}
            </div>
          ) : (
            <ul className={cn('stagger-enter', LIST_BLEED_CLASS)}>
              {rules.map((rule) => (
                <li key={rule.id} className="group flex min-h-11 items-center gap-3 border-b-hairline px-2 transition-colors duration-150 hover:bg-secondary/35">
                  <span className="min-w-0 flex-1 truncate text-sm">
                    <span className="font-medium text-foreground">{rule.title}</span>
                    <span className="text-muted-foreground" data-ph-mask="">
                      {' · '}
                      {rule.companyName}
                    </span>
                    <span className="text-muted-foreground sm:hidden"> · {scheduleOf(rule)}</span>
                  </span>
                  <span className="hidden w-44 shrink-0 truncate text-xs text-muted-foreground sm:inline">{scheduleOf(rule)}</span>
                  <span className="hidden w-40 shrink-0 truncate text-xs text-muted-foreground md:inline" data-ph-mask="">
                    {nameOf(rule.ownerId)}
                  </span>
                  {!rule.ownerId && <Badge variant="outline">{t('no_owner_chip')}</Badge>}
                  <span className={cn('flex shrink-0 items-center gap-1', HOVER_REVEAL_CLASS, !writable.has(rule.company_id) && 'invisible')}>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={t('edit_named', { title: rule.title, client: rule.companyName })}
                      onClick={() => openDialog(rule)}
                    >
                      <PencilIcon className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={t('remove_named', { title: rule.title, client: rule.companyName })}
                      onClick={() => remove(rule)}
                    >
                      <TrashIcon className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </span>
                </li>
              ))}
              {rules.length === 0 && <li className="px-2 py-3 text-sm text-muted-foreground">{t('empty_filtered')}</li>}
            </ul>
          )}
        </>
      )}

      <TaskRuleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        rule={dialogRule}
        session={dialogSession}
        clients={data.clients.filter((client) => writable.has(client.id))}
        members={data.members}
        currentUserId={data.userId}
        onSaved={(message, session) => {
          toast({ title: message })
          if (session === currentSession.current) setDialogOpen(false)
          router.refresh()
        }}
      />
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
