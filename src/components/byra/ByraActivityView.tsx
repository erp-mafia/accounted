'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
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
import { CpuChipIcon, PaperClipIcon, QueueListIcon } from '@/components/icons'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { openCompanyHref } from '@/lib/company/open-link'
import { cn, formatAmount, formatDateTime } from '@/lib/utils'
import type { ActivityRow, ActivityState, ActivityWho, ByraActivity } from '@/lib/byra/activity'
import { ActivityDrawer } from './ActivityDrawer'
import { isMachineActor, useActorWords, useToolLabel } from './activity-words'

type View = 'all' | ActivityState
type WhoFilter = 'all' | ActivityWho

/**
 * The byrå's Aktivitet: one line per thing that happened at a client, newest
 * first, with who did it and where it landed. A line opens its drawer: the
 * verifikat with its underlag, the proposal waiting, or what stopped.
 */
export default function ByraActivityView({ data }: { data: ByraActivity }) {
  const t = useTranslations('byra_activity')
  const proposalTitle = useProposalTitle()
  const toolLabel = useToolLabel()
  const actorWords = useActorWords()

  const [view, setView] = useState<View>('all')
  const [client, setClient] = useState<string>('all')
  const [who, setWho] = useState<WhoFilter>('all')
  const [query, setQuery] = useState('')
  const [shown, setShown] = useState(SHOW_MORE_STEP)
  const [openKey, setOpenKey] = useState<string | null>(null)

  const whatOf = (row: ActivityRow): string => {
    if (row.state === 'booked') return row.description ?? ''
    if (row.state === 'waiting') return proposalTitle({ title: row.title ?? '', title_i18n: row.titleI18n as never })
    return toolLabel(row.tool ?? '')
  }

  // Filtered by everything but the view, so the segments count what the other filters leave.
  const base = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return data.rows.filter((row) => {
      if (client !== 'all' && row.companyId !== client) return false
      if (who !== 'all' && row.who !== who) return false
      if (!needle) return true
      return [row.companyName, row.voucher ?? '', whatOf(row), actorWords(row)].some((text) => text.toLowerCase().includes(needle))
    })
    // whatOf and actorWords read only the row and the message catalogues.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.rows, client, who, query])

  const counts = useMemo(() => {
    const c = { booked: 0, waiting: 0, stopped: 0 }
    for (const row of base) c[row.state] += 1
    return c
  }, [base])
  const rows = view === 'all' ? base : base.filter((row) => row.state === view)
  const openRow = openKey ? (data.rows.find((row) => row.key === openKey) ?? null) : null

  const clientItems = [{ id: 'all', label: t('client_all') }, ...data.clients.map((c) => ({ id: c.id, label: c.name }))]
  const whoItems: Array<{ id: WhoFilter; label: string }> = [
    { id: 'all', label: t('who_all') },
    { id: 'agent', label: t('who_agent') },
    { id: 'person', label: t('who_person') },
    { id: 'client', label: t('who_client') },
  ]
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

  return (
    <div className="space-y-8">
      {header}

      {data.rows.length === 0 ? (
        <EmptyState icon={QueueListIcon} title={t('empty', { days: data.days })} />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<View>
              value={view}
              onChange={(next) => {
                setView(next)
                setShown(SHOW_MORE_STEP)
              }}
              options={[
                { value: 'all', label: t('seg_all'), count: base.length },
                { value: 'booked', label: t('seg_booked'), count: counts.booked },
                { value: 'waiting', label: t('seg_waiting'), count: counts.waiting },
                { value: 'stopped', label: t('seg_stopped'), count: counts.stopped },
              ]}
              aria-label={t('seg_label')}
            />
            <ContextPicker
              items={clientItems}
              value={client}
              onChange={setClient}
              triggerLabel={clientItems.find((item) => item.id === client)?.label ?? t('client_all')}
              ariaLabel={t('client_picker')}
            />
            <ContextPicker
              items={whoItems}
              value={who}
              onChange={(id) => setWho(id as WhoFilter)}
              triggerLabel={who === 'all' ? t('who_picker') : (whoItems.find((item) => item.id === who)?.label ?? t('who_picker'))}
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

          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'w-36')}>{t('col_time')}</th>
                  <th className={TH_CLASS}>{t('col_client')}</th>
                  <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_who')}</th>
                  <th className={TH_CLASS}>{t('col_what')}</th>
                  <th className={cn(TH_CLASS, 'hidden text-right md:table-cell')}>{t('col_amount')}</th>
                  <th className={TH_CLASS}>{t('col_state')}</th>
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={cn(TD_CLASS, 'text-muted-foreground')}>
                      {t('no_hits')}{' '}
                      {filtered && (
                        <Button variant="link" onClick={clearFilters}>
                          {t('clear_filters')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ) : (
                  rows.slice(0, shown).map((row) => (
                    <ActivityLine
                      key={row.key}
                      row={row}
                      what={whatOf(row)}
                      who={actorWords(row)}
                      onOpen={() => setOpenKey(row.key)}
                    />
                  ))
                )}
              </tbody>
            </table>
          </div>
          <ShowMoreFooter shown={Math.min(shown, rows.length)} total={rows.length} onMore={() => setShown((n) => n + SHOW_MORE_STEP)} />
          {(data.capped.booked || data.capped.stopped) && <p className="text-xs text-muted-foreground">{t('capped')}</p>}
        </div>
      )}

      <ActivityDrawer row={openRow} what={openRow ? whatOf(openRow) : ''} onClose={() => setOpenKey(null)} />
    </div>
  )
}

function ActivityLine({ row, what, who, onOpen }: { row: ActivityRow; what: string; who: string; onOpen: () => void }) {
  const t = useTranslations('byra_activity')
  return (
    <tr className="group cursor-pointer hover:bg-secondary/35" onClick={onOpen}>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground date-figures')}>{formatDateTime(row.at)}</td>
      <td className={cn(TD_CLASS, 'max-w-48 truncate text-foreground')}>{row.companyName}</td>
      <td className={cn(TD_CLASS, 'hidden max-w-56 md:table-cell')}>
        <span className="flex min-w-0 items-center gap-1.5">
          {isMachineActor(row.actorType) && <CpuChipIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className="truncate">{who}</span>
          {row.who === 'client' && <Badge variant="secondary">{t('client_tag')}</Badge>}
        </span>
      </td>
      <td className={cn(TD_CLASS, 'max-w-80')}>
        <button type="button" className="flex w-full min-w-0 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 rounded-md" onClick={onOpen}>
          <span className="truncate text-foreground">{what}</span>
          {row.state === 'stopped' && (row.count ?? 1) > 1 && <span className="shrink-0 text-muted-foreground tabular-nums">{t('repeated_short', { count: row.count ?? 1 })}</span>}
          {row.hasUnderlag && <PaperClipIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-label={t('has_underlag')} />}
        </button>
      </td>
      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums md:table-cell')}>{row.amount != null ? formatAmount(row.amount) : ''}</td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
        {row.state === 'booked' && <span className="text-muted-foreground tabular-nums">{t('state_booked', { voucher: row.voucher ?? '' })}</span>}
        {row.state === 'waiting' && row.operationId && (
          <Link
            href={openCompanyHref(row.companyId, `/pending/${row.operationId}`)}
            onClick={(event) => event.stopPropagation()}
            className="text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground"
          >
            {t('state_waiting')}
          </Link>
        )}
        {row.state === 'stopped' && <Badge variant="destructive">{t('state_stopped')}</Badge>}
      </td>
    </tr>
  )
}
