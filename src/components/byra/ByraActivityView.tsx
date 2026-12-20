'use client'

import { useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ContextPicker } from '@/components/common/ContextPicker'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { EmptyByraClients, EmptyState } from '@/components/ui/empty-state'
import { LIST_BLEED_CLASS, ShowMoreFooter, SHOW_MORE_STEP, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { CpuChipIcon, QueueListIcon } from '@/components/icons'
import { useDayHeading } from '@/components/dashboard/DoneDays'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { readListSearch } from '@/lib/navigation/list-view-query'
import { timeOfDayStockholm, todayIsoStockholm } from '@/lib/dates/iso'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'
import type { ActivityRow, ByraActivity } from '@/lib/byra/activity'
import { ActivityDrawer } from './ActivityDrawer'
import { FullWidthCell, GroupBand, type ColumnSpan } from './GroupBand'
import { isMachineActor, useActorWords, useToolLabel } from './activity-words'

export const ACTIVITY_PATH = '/byra/activity'

const VIEWS = ['all', 'waiting', 'stopped', 'missing'] as const
type View = (typeof VIEWS)[number]
const WHO_FILTERS = ['all', 'agent', 'person', 'client'] as const
type WhoFilter = (typeof WHO_FILTERS)[number]

/** Klient, Vad and Läge on a phone; Tid, Vem and Belopp join them from md up. */
const COLUMNS: ColumnSpan = { phone: 3, more: 3 }

/** The three views hold what someone may have to act on; the rest is the log. */
function inView(row: ActivityRow, view: View): boolean {
  if (view === 'all') return true
  return view === 'missing' ? row.missingUnderlag === true : row.state === view
}

/** `value` when it is one of the list's own choices, else the first (an old or hand-written address). */
function oneOf<T extends string>(choices: readonly T[], value: string | null): T {
  return choices.find((choice) => choice === value) ?? choices[0]
}

/**
 * The byrå's Aktivitet: one line per thing that happened at a client, a day
 * at a time with the newest first, and who did it. The segments hold what may
 * need someone: proposals that wait, writes that stopped, verifikat without
 * an underlag. A line opens its drawer, which steps through the list as it is
 * filtered. The view lives in the address, so coming back from a client finds
 * the list, and the open line, as they were.
 */
export default function ByraActivityView({ data }: { data: ByraActivity }) {
  const t = useTranslations('byra_activity')
  const proposalTitle = useProposalTitle()
  const toolLabel = useToolLabel()
  const actorWords = useActorWords()
  const dayHeading = useDayHeading(data.today)
  const address = useSearchParams()

  const [view, setView] = useState<View>(() => oneOf(VIEWS, address.get('view')))
  const [client, setClient] = useState<string>(() =>
    oneOf(
      ['all', ...data.clients.map((c) => c.id)],
      address.get('client'),
    ),
  )
  const [who, setWho] = useState<WhoFilter>(() => oneOf(WHO_FILTERS, address.get('who')))
  const [query, setQuery] = useState(() => readListSearch(address))
  const [shown, setShown] = useState(SHOW_MORE_STEP)
  const [openKey, setOpenKey] = useState<string | null>(() => address.get('open'))

  const whatOf = (row: ActivityRow): string => {
    if (row.state === 'booked') return row.description ?? ''
    if (row.state === 'waiting') return proposalTitle({ title: row.title ?? '', title_i18n: row.titleI18n as never })
    return toolLabel(row.tool ?? '')
  }

  // In the list the client's own side is said as that; their name is in the drawer.
  const whoOf = (row: ActivityRow): string => {
    if (row.who !== 'client') return actorWords(row)
    if (isMachineActor(row.actorType)) return actorWords({ ...row, personName: t('client_agent') })
    return row.personName ? t('client_person', { person: row.personName }) : t('who_client')
  }

  // Filtered by everything but the view, so the segments count what the other filters leave.
  const base = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return data.rows.filter((row) => {
      if (client !== 'all' && row.companyId !== client) return false
      if (who !== 'all' && row.who !== who) return false
      if (!needle) return true
      return [row.companyName, row.voucher ?? '', whatOf(row), row.message ?? '', actorWords(row)].some((text) => text.toLowerCase().includes(needle))
    })
    // whatOf and actorWords read only the row and the message catalogues.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.rows, client, who, query])

  const countOf = (of: View) => base.reduce((n, row) => n + (inView(row, of) ? 1 : 0), 0)
  const rows = useMemo(() => base.filter((row) => inView(row, view)), [base, view])
  const days = useMemo(() => {
    const perDay = new Map<string, number>()
    for (const row of rows) {
      const day = todayIsoStockholm(new Date(row.at))
      perDay.set(day, (perDay.get(day) ?? 0) + 1)
    }
    return perDay
  }, [rows])

  // A line of an old address that is no longer in the list opens nothing.
  const openIndex = openKey ? rows.findIndex((row) => row.key === openKey) : -1
  const openRow = openIndex >= 0 ? rows[openIndex] : null

  useListViewAddress(ACTIVITY_PATH, {
    q: query,
    view: view === 'all' ? null : view,
    client: client === 'all' ? null : client,
    who: who === 'all' ? null : who,
    open: openRow?.key ?? null,
  })

  const clientItems = [{ id: 'all', label: t('client_all') }, ...data.clients.map((c) => ({ id: c.id, label: c.name }))]
  const whoItems = WHO_FILTERS.map((id) => ({ id, label: t(`who_${id}`) }))
  const filtered = client !== 'all' || who !== 'all' || query.trim() !== ''
  const clearFilters = () => {
    setClient('all')
    setWho('all')
    setQuery('')
  }

  const header = <PageHeader title={t('title')} help={<HelpPopover>{t('help', { days: data.days })}</HelpPopover>} />

  if (data.clients.length === 0) {
    return (
      <div className="space-y-8">
        {header}
        <EmptyByraClients canCreate={data.role === 'owner' || data.role === 'admin'} />
      </div>
    )
  }

  const visible = rows.slice(0, shown)
  return (
    <div className="space-y-8">
      {header}

      {data.rows.length === 0 ? (
        <EmptyState icon={QueueListIcon} title={t('empty', { days: data.days })} />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="max-w-full overflow-x-auto rounded-lg">
              <SegmentedControl<View>
                className="whitespace-nowrap"
                value={view}
                onChange={(next) => {
                  setView(next)
                  setShown(SHOW_MORE_STEP)
                }}
                options={VIEWS.map((value) => ({ value, label: t(`seg_${value}`), count: countOf(value) }))}
                aria-label={t('seg_label')}
              />
            </div>
            <ContextPicker
              items={clientItems}
              value={client}
              onChange={setClient}
              triggerLabel={client === 'all' ? t('client_picker') : (clientItems.find((item) => item.id === client)?.label ?? t('client_picker'))}
              ariaLabel={t('client_picker')}
            />
            <ContextPicker
              items={whoItems}
              value={who}
              onChange={(id) => setWho(oneOf(WHO_FILTERS, id))}
              triggerLabel={who === 'all' ? t('who_picker') : t(`who_${who}`)}
              ariaLabel={t('who_picker')}
            />
            <ToolbarSearch
              containerClassName={TOOLBAR_SEARCH_END_CLASS}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('search')}
              aria-label={t('search')}
            />
          </div>

          <div className={LIST_BLEED_CLASS}>
            {/* Fixed columns: a long name or text is cut in its own column, never the page pushed sideways. */}
            <table className="w-full table-fixed border-collapse text-sm">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'hidden w-15 md:table-cell')}>{t('col_time')}</th>
                  <th className={cn(TH_CLASS, 'w-[36%] md:w-[18%]')}>{t('col_client')}</th>
                  <th className={TH_CLASS}>{t('col_what')}</th>
                  <th className={cn(TH_CLASS, 'hidden w-[22%] md:table-cell')}>{t('col_who')}</th>
                  <th className={cn(TH_CLASS, 'hidden w-25 text-right md:table-cell')}>{t('col_amount')}</th>
                  <th className={cn(TH_CLASS, 'w-32 md:w-44')}>{t('col_state')}</th>
                </tr>
              </thead>
              {rows.length === 0 ? (
                <tbody>
                  <tr>
                    <FullWidthCell span={COLUMNS} className={cn(TD_CLASS, 'text-muted-foreground')}>
                      {filtered ? t('no_hits') : t(`none_${view}`)}{' '}
                      {filtered && (
                        <Button variant="link" onClick={clearFilters}>
                          {t('clear_filters')}
                        </Button>
                      )}
                    </FullWidthCell>
                  </tr>
                </tbody>
              ) : (
                [...days].map(([day, count]) => {
                  const ofDay = visible.filter((row) => todayIsoStockholm(new Date(row.at)) === day)
                  return ofDay.length === 0 ? null : (
                    <tbody key={day} className="stagger-enter">
                      <GroupBand label={dayHeading(day)} count={count} span={COLUMNS} />
                      {ofDay.map((row) => (
                        <ActivityLine key={row.key} row={row} what={whatOf(row)} who={whoOf(row)} onOpen={() => setOpenKey(row.key)} />
                      ))}
                    </tbody>
                  )
                })
              )}
            </table>
          </div>
          <ShowMoreFooter shown={visible.length} total={rows.length} onMore={() => setShown((n) => n + SHOW_MORE_STEP)} />
          {(data.capped.booked || data.capped.waiting || data.capped.stopped) && <p className="text-xs text-muted-foreground">{t('capped')}</p>}
        </div>
      )}

      <ActivityDrawer
        row={openRow}
        what={openRow ? whatOf(openRow) : ''}
        position={{ index: openIndex + 1, total: rows.length }}
        onStep={(step) => setOpenKey(rows[openIndex + step]?.key ?? openKey)}
        onClose={() => setOpenKey(null)}
      />
    </div>
  )
}

function ActivityLine({ row, what, who, onOpen }: { row: ActivityRow; what: string; who: string; onOpen: () => void }) {
  const t = useTranslations('byra_activity')
  return (
    <tr className="group cursor-pointer hover:bg-secondary/35" onClick={onOpen}>
      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground date-figures md:table-cell')}>{timeOfDayStockholm(new Date(row.at))}</td>
      <td className={cn(TD_CLASS, 'truncate text-foreground')}>{row.companyName}</td>
      <td className={TD_CLASS}>
        <button
          type="button"
          className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          onClick={(event) => {
            event.stopPropagation()
            onOpen()
          }}
        >
          <span className="truncate text-foreground">{what}</span>
          {row.state === 'stopped' && (row.count ?? 1) > 1 && <span className="shrink-0 text-muted-foreground tabular-nums">{t('repeated_short', { count: row.count ?? 1 })}</span>}
          {/* Why it stopped, where the column has room for it: the list then answers before the drawer does. */}
          {row.state === 'stopped' && row.message && <span className="hidden min-w-0 flex-1 truncate text-muted-foreground min-[1440px]:inline">{row.message}</span>}
        </button>
      </td>
      <td className={cn(TD_CLASS, 'hidden md:table-cell')}>
        <span className="flex min-w-0 items-center gap-1.5">
          {isMachineActor(row.actorType) && <CpuChipIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className="truncate">{who}</span>
        </span>
      </td>
      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums md:table-cell')}>
        {row.amount == null ? '' : row.currency ? formatCurrency(row.amount, row.currency) : formatAmount(row.amount)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
        {row.state === 'booked' && (
          <span className="flex items-center gap-2">
            <span className={cn('text-muted-foreground tabular-nums', row.missingUnderlag && 'hidden md:inline')}>{row.voucher}</span>
            {row.missingUnderlag && <Badge variant="warning">{t('chip_missing')}</Badge>}
          </span>
        )}
        {row.state === 'waiting' && <span className="text-foreground">{t('state_waiting')}</span>}
        {row.state === 'stopped' && <Badge variant="destructive">{t('state_stopped')}</Badge>}
      </td>
    </tr>
  )
}

