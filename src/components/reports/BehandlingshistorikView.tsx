'use client'

import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { ArrowUpTrayIcon, ClockIcon, Cog6ToothIcon, SparklesIcon, UserIcon, type Icon } from '@/components/icons'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { ContextPicker } from '@/components/common/ContextPicker'
import { REPORT_FILTER_SLOT_ID, ReportExportMenu } from '@/components/reports/ReportExportMenu'
import { formatDateTime } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { DateRangeValue } from '@/components/common/ReportDateRange'
import {
  BEHANDLINGSHISTORIK_CATEGORIES,
  type BehandlingshistorikCategory,
  type BehandlingshistorikReport,
} from '@/lib/reports/behandlingshistorik-types'
import {
  actorKindsPresent,
  behandlingshistorikRows,
  filterBehandlingshistorik,
  type BehandlingshistorikActorKind,
} from '@/lib/reports/behandlingshistorik-filter'

type CategoryFilter = 'all' | BehandlingshistorikCategory
type KindFilter = 'all' | BehandlingshistorikActorKind

/** One quiet glyph per kind of actor, beside the actor's own words. */
const ACTOR_KIND_ICONS: Record<BehandlingshistorikActorKind, Icon> = {
  person: UserIcon,
  agent: SparklesIcon,
  system: Cog6ToothIcon,
  import: ArrowUpTrayIcon,
}

/** The kind's glyph, named on hover and to a screen reader; the actor's words stay beside it. */
function ActorKindGlyph({ kind, label }: { kind: BehandlingshistorikActorKind; label: string }) {
  const Glyph = ACTOR_KIND_ICONS[kind]
  return (
    <div title={label} className="mt-0.5 flex shrink-0">
      <Glyph className="h-4 w-4" />
      <span className="sr-only">{label}</span>
    </div>
  )
}

function buildQuery(periodId: string, dateRange: DateRangeValue): string {
  const params = new URLSearchParams({ period_id: periodId })
  if (dateRange.fromDate) params.set('from_date', dateRange.fromDate)
  if (dateRange.toDate) params.set('to_date', dateRange.toDate)
  return params.toString()
}

/** A count as a picker row's note: nothing for none, like the segments' count tiles. */
function countNote(count: number): string | undefined {
  return count > 0 ? String(count) : undefined
}

/**
 * Behandlingshistorik report body (BFL 5 kap. 11 §). Event labels arrive in
 * Swedish from the read model (räkenskapsinformation); the chrome here
 * (headers, filters, counts) is translated. The category, who and search
 * filters narrow what is loaded; the exports always carry the whole window.
 */
export function BehandlingshistorikView({
  periodId,
  dateRange,
}: {
  periodId: string
  dateRange: DateRangeValue
}) {
  const t = useTranslations('reports')
  const tCommon = useTranslations('common')
  const [data, setData] = useState<BehandlingshistorikReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<CategoryFilter>('all')
  const [kind, setKind] = useState<KindFilter>('all')
  const [search, setSearch] = useState('')
  // Typing stays immediate; the list follows when React has time.
  const deferredSearch = useDeferredValue(search)
  // Bumped by "Försök igen" to ask again for the same query.
  const [attempt, setAttempt] = useState(0)
  // The end of the page's picker row: "Utförd av" and the search share the
  // row with the period instead of starting a row of their own.
  const [filterSlot, setFilterSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setFilterSlot(document.getElementById(REPORT_FILTER_SLOT_ID))
  }, [])

  const query = buildQuery(periodId, dateRange)

  useEffect(() => {
    if (!periodId) return
    let cancelled = false
    const run = async () => {
      setLoading(true)
      setError(null)
      try {
        const res = await fetch(`/api/reports/behandlingshistorik?${query}`)
        const result = await res.json()
        if (cancelled) return
        if (!res.ok || result.error) {
          setError(getErrorMessage(result))
        } else {
          setData(result.data)
        }
      } catch {
        if (!cancelled) setError(t('bh_error'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    run()
    return () => {
      cancelled = true
    }
    // t is stable for the mounted locale; the query string is the real input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodId, query, attempt])

  const rows = useMemo(() => (data ? behandlingshistorikRows(data.events) : []), [data])
  const kinds = useMemo(() => actorKindsPresent(rows), [rows])
  // A choice the loaded window has no events for reads as all, so a new
  // window never opens on an empty list behind a choice it does not show.
  const category: CategoryFilter = filter !== 'all' && data && data.by_category[filter] > 0 ? filter : 'all'
  const actorKind: KindFilter = kind !== 'all' && kinds.includes(kind) ? kind : 'all'
  const filtered = useMemo(
    () => filterBehandlingshistorik(rows, { category, kind: actorKind, search: deferredSearch }),
    [rows, category, actorKind, deferredSearch],
  )

  if (loading) {
    return (
      <LateReveal>
        {[1, 2, 3, 4, 5, 6].map((i) => (
          <div key={i} className="flex h-9 items-center gap-6 border-b-hairline">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3.5 w-72" />
            <Skeleton className="ml-auto h-3.5 w-24" />
          </div>
        ))}
      </LateReveal>
    )
  }

  if (error) {
    return (
      <LoadError title={error} onRetry={() => setAttempt((n) => n + 1)} />
    )
  }

  if (!data || data.events.length === 0) {
    return <EmptyState icon={ClockIcon} title={t('bh_empty_title')} description={t('bh_empty_desc')} />
  }

  const filterOptions = [
    { value: 'all' as CategoryFilter, label: t('bh_filter_all'), count: filtered.categoryCounts.all },
    ...BEHANDLINGSHISTORIK_CATEGORIES.filter((c) => data.by_category[c] > 0).map((c) => ({
      value: c as CategoryFilter,
      label: t(`bh_cat_${c}`),
      count: filtered.categoryCounts[c],
    })),
  ]

  const kindChoices: KindFilter[] = ['all', ...kinds]
  const clearSearch = () => {
    setSearch('')
    setKind('all')
  }

  // Who did it (only when the window holds more than one kind) and the search.
  const quickFilters = (
    <>
      {kinds.length > 1 && (
        <ContextPicker
          ariaLabel={t('bh_actor_filter_aria')}
          value={actorKind}
          onChange={(id) => {
            const next = kindChoices.find((k) => k === id)
            if (next) setKind(next)
          }}
          triggerLabel={actorKind === 'all' ? t('bh_col_actor') : t(`bh_actor_${actorKind}`)}
          items={kindChoices.map((k) => ({
            id: k,
            label: k === 'all' ? t('bh_filter_all') : t(`bh_actor_${k}`),
            annotation: countNote(filtered.kindCounts[k]),
          }))}
        />
      )}
      <ToolbarSearch
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={t('bh_search_placeholder')}
        aria-label={t('bh_search_placeholder')}
        containerClassName={TOOLBAR_SEARCH_END_CLASS}
      />
    </>
  )
  const narrowed = filtered.rows.length !== rows.length

  return (
    <div className="space-y-4">
      {filterSlot ? createPortal(quickFilters, filterSlot) : <div className="flex flex-wrap items-center gap-2">{quickFilters}</div>}
      <div className="max-w-full overflow-x-auto rounded-lg">
        <SegmentedControl
          className="whitespace-nowrap"
          value={category}
          onChange={setFilter}
          options={filterOptions}
          aria-label={t('bh_filter_aria')}
        />
      </div>
      <ReportExportMenu
        items={[
          { format: 'pdf', href: `/api/reports/behandlingshistorik?${query}&format=pdf` },
          { format: 'xlsx', href: `/api/reports/behandlingshistorik?${query}&format=xlsx` },
          { format: 'csv', href: `/api/reports/behandlingshistorik?${query}&format=csv` },
        ]}
      />

      <p className="text-sm text-muted-foreground tabular-nums">
        {narrowed
          ? t('bh_summary_filtered', { shown: filtered.rows.length, count: data.total_events })
          : t('bh_summary', { count: data.total_events })}{' '}
        · {data.range.from} {t('bh_range_to')} {data.range.to}
        {data.app_version ? ` · ${t('bh_version')}: ${data.app_version}` : ''}
      </p>

      {filtered.rows.length === 0 ? (
        // No hits: one line in the list, with the way back.
        <p className="px-1 py-3 text-[13px] text-muted-foreground">
          {t('bh_no_hits')}{' '}
          <button type="button" className={QUIET_LINK_CLASS} onClick={clearSearch}>
            {tCommon('clear_search')}
          </button>
        </p>
      ) : (
        <Card>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[760px]">
                <thead className="[&_th]:font-medium [&_th]:text-xs [&_th]:text-muted-foreground">
                  <tr className="border-b-hairline text-left">
                    <th className="px-4 py-2 w-40">{t('bh_col_time')}</th>
                    <th className="px-4 py-2">{t('bh_col_event')}</th>
                    <th className="px-4 py-2 w-56">{t('bh_col_actor')}</th>
                    <th className="px-4 py-2">{t('bh_col_details')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.rows.map(({ event: e, kind: rowKind }) => (
                    <tr key={e.id} className="border-b-hairline last:border-0 align-top">
                      <td className="px-4 py-2 tabular-nums whitespace-nowrap text-muted-foreground">
                        {formatDateTime(e.occurred_at)}
                      </td>
                      <td className="px-4 py-2">
                        <div>{e.event}</div>
                        {e.object && (
                          <div className="font-mono text-xs text-muted-foreground">{e.object}</div>
                        )}
                      </td>
                      <td className="px-4 py-2 text-muted-foreground break-words">
                        <div className="flex items-start gap-1.5">
                          <ActorKindGlyph kind={rowKind} label={t(`bh_actor_kind_${rowKind}`)} />
                          <div className="min-w-0">
                            {e.actor.label}
                            {e.verified && (
                              <div className="mt-0.5 text-xs">
                                {t('bh_verified_by_database')}: {e.verified.label}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-2">
                        {e.details.length > 0 && (
                          <ul className="space-y-0.5 text-xs text-muted-foreground">
                            {e.details.map((d, i) => (
                              <li key={i}>{d}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
