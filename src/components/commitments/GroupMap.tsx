'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { useToast } from '@/components/ui/use-toast'
import { BolagetHeader } from '@/components/bolaget/BolagetHeader'
import { ADD_COMPANY_HREF } from '@/components/settings/company-deletion'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatDateLong } from '@/lib/utils'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { performCompanySwitch } from '@/lib/company/switch-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { GroupMap as GroupMapData, GroupMapEdge, GroupMapNode, GroupMapSource } from '@/lib/commitments/group-map'
import { CARD_H, CARD_W, layoutGroupMap } from '@/lib/commitments/group-map-layout'
import { GroupLinkDialog } from './CommitmentDialogs'

type View = 'map' | 'list'
type Selection = { kind: 'node'; key: string } | { kind: 'edge'; key: string } | null

const H2_CLASS = 'text-xs font-medium text-muted-foreground'

/** "25-50 %" or "> 50 %" from a register band; the band itself when it holds no number. */
function bandShort(band: string, t: ReturnType<typeof useTranslations>): string {
  // Only a band written in words ("Mer än 25 procent men högst 50 procent") has its limits in it; a bare code does not.
  if (!/procent|%/i.test(band)) return t('band')
  const nums = band.match(/\d+/g)
  if (nums && nums.length >= 2) return t('band_range', { from: nums[0], to: nums[1] })
  if (nums && nums.length === 1) return t('band_over', { from: nums[0] })
  return t('band')
}

/** What the provider read, said the way the page says it; an unknown kind is just "public". */
const PUBLIC_LABELS: Record<string, string> = { Minutes: 'label_minutes', AnnualReport: 'label_annual_report', Bolagsverket: 'label_bolagsverket' }

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

/**
 * The Koncern page: the reader's companies, who owns them and what they own,
 * as a map (owners above what they own) or a list of the links. Public data
 * fills it first, fetched once per tree and kept 30 days; the aktiebok and
 * what a person adds win over it. A dashed line is public data only; a dashed
 * company is not in Accounted. Nothing is posted.
 */
export function GroupMap() {
  const t = useTranslations('group_map')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()

  const [map, setMap] = useState<GroupMapData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [view, setView] = useState<View>('map')
  const [selected, setSelected] = useState<Selection>(null)
  const [refreshing, setRefreshing] = useState(false)
  // A refresh that failed says so beside its button, never in a toast.
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const autoRefreshed = useRef(false)

  const pct = useMemo(() => new Intl.NumberFormat(locale === 'en' ? 'en-GB' : 'sv-SE', { maximumFractionDigits: 2 }), [locale])

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/commitments/group-map')
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoadError(getErrorMessage(body, { locale, fallback: t('load_failed') }))
        return
      }
      setMap(body.data as GroupMapData)
      setLoadError(null)
    } catch {
      setLoadError(t('load_failed'))
    }
  }, [locale, t])

  const refresh = useCallback(async (quiet: boolean) => {
    setRefreshing(true)
    setRefreshError(null)
    try {
      const res = await fetch('/api/commitments/group-map/refresh', { method: 'POST' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (!quiet) setRefreshError(getErrorMessage(body, { locale, fallback: t('refresh_failed') }))
        return
      }
      const data = body.data as GroupMapData & { refresh: { stopped: string | null } }
      setMap(data)
      if (data.refresh.stopped && !quiet) setRefreshError(t('refresh_stopped'))
    } finally {
      setRefreshing(false)
    }
  }, [locale, t])

  useEffect(() => {
    void load()
  }, [load])

  // The first visit fetches the public trees the map has never had, once.
  useEffect(() => {
    if (!map || autoRefreshed.current || !canWrite || map.trees_due === 0 || map.public_fetched_at) return
    autoRefreshed.current = true
    void refresh(true)
  }, [map, canWrite, refresh])

  const nodeByKey = useMemo(() => new Map((map?.nodes ?? []).map((n) => [n.key, n])), [map])
  const layout = useMemo(() => {
    if (!map) return null
    return layoutGroupMap(
      map.nodes.map((n) => ({ key: n.key, name: n.name })),
      map.edges.map((e) => ({ key: e.key, owner: e.owner, owned: e.owned, weight: e.capital_pct, majority: (e.capital_pct ?? 0) > 50 && nodeByKey.get(e.owner)?.kind === 'company' })),
    )
  }, [map, nodeByKey])

  const shareLabel = useCallback((e: Pick<GroupMapEdge, 'capital_pct' | 'shares' | 'band'>): string => {
    if (e.capital_pct !== null) return t('pct', { value: pct.format(e.capital_pct) })
    if (e.shares !== null) return t('shares', { count: e.shares })
    if (e.band) return bandShort(e.band, t)
    return t('owner')
  }, [pct, t])

  const outside = useMemo(() => {
    if (!map) return []
    const linked = new Set(map.edges.flatMap((e) => {
      const a = nodeByKey.get(e.owner)
      const b = nodeByKey.get(e.owned)
      return [a?.company_id ? e.owned : null, b?.company_id ? e.owner : null]
    }).filter((k): k is string => Boolean(k)))
    return map.nodes.filter((n) => n.kind === 'company' && !n.company_id && n.org_number && linked.has(n.key))
  }, [map, nodeByKey])

  const nodeMeta = (n: GroupMapNode): string => {
    if (n.kind === 'person') return t('person')
    if (n.org_number) return formatOrgNumberDisplay(n.org_number)
    if (n.company_id) return t('in_accounted')
    return n.country && n.country !== 'SE' ? new Intl.DisplayNames([locale === 'en' ? 'en' : 'sv'], { type: 'region' }).of(n.country) ?? n.country : ''
  }

  const companyName = (companyId: string): string => map?.nodes.find((n) => n.company_id === companyId)?.name ?? ''

  const sourceLine = (s: GroupMapSource): string => {
    const company = companyName(s.company_id)
    const what = s.capital_pct !== null
      ? [t('capital', { value: pct.format(s.capital_pct) }), s.votes_pct !== null && s.votes_pct !== s.capital_pct ? t('votes', { value: pct.format(s.votes_pct) }) : null].filter(Boolean).join(', ')
      : s.shares !== null ? t('shares', { count: s.shares }) : s.band ?? ''
    const where = s.kind === 'aktiebok' ? t('source_aktiebok', { company }) : s.kind === 'group_link' ? t('source_group_link', { company }) : s.label && PUBLIC_LABELS[s.label] ? t('source_public', { label: t(PUBLIC_LABELS[s.label]!) }) : t('source_public_plain')
    const when = s.as_of ? t('as_of', { date: formatDateLong(s.as_of, locale) }) : ''
    return [where, what, when].filter(Boolean).join(' · ')
  }

  if (loadError && !map) {
    return (
      <div className="space-y-8">
        <BolagetHeader title={t('title')} help={t('help')} />
        <LoadError description={loadError} onRetry={() => void load()} />
      </div>
    )
  }

  const selectedNode = selected?.kind === 'node' ? nodeByKey.get(selected.key) ?? null : null
  const selectedEdge = selected?.kind === 'edge' ? map?.edges.find((e) => e.key === selected.key) ?? null : null

  return (
    <div className="space-y-8">
      <BolagetHeader
        title={t('title')}
        help={t('help')}
        action={canWrite ? <Button size="toolbar" onClick={() => setAddOpen(true)}>{t('add_link')}</Button> : undefined}
        toolbar={
          <SegmentedControl<View>
            aria-label={t('view_label')}
            value={view}
            onChange={setView}
            options={[{ value: 'map', label: t('view_map') }, { value: 'list', label: t('view_list') }]}
          />
        }
        toolbarEnd={
          map ? (
            <>
              {refreshError && <span className="text-xs text-destructive">{refreshError}</span>}
              <span className="date-figures text-xs text-muted-foreground">
                {map.public_fetched_at ? t('public_from', { date: formatDateLong(map.public_fetched_at, locale) }) : t('public_none')}
              </span>
              {canWrite && (
                <Button variant="ghost" size="toolbar" loading={refreshing} disabled={map.trees_due === 0} title={map.trees_due === 0 ? t('refresh_wait') : undefined} onClick={() => void refresh(false)}>
                  {t('refresh')}
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      {!map ? (
        <LateReveal>
          <Skeleton className="h-[320px] w-full" />
        </LateReveal>
      ) : (
        <div className="space-y-4">
          {outside.length > 0 && (
            <AttnLine action={{ label: t('add_company'), href: ADD_COMPANY_HREF }}>
              {t('outside_attn', { count: outside.length })}
            </AttnLine>
          )}

          {map.edges.length === 0 ? (
            <EmptyState title={t('empty')} actionLabel={canWrite ? t('add_link') : undefined} onAction={canWrite ? () => setAddOpen(true) : undefined} />
          ) : view === 'map' && layout ? (
            <div className="-mx-2 overflow-x-auto px-2 pb-2">
              <div className="relative stagger-enter" style={{ width: layout.width, height: layout.height }}>
                {layout.bands.map((b) => (
                  <div key={`band-${b.key}`} className="absolute rounded-lg bg-secondary/35" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
                    <span className="absolute left-4 top-1.5 text-xs text-muted-foreground" data-ph-mask="">
                      {t('group_band', { name: b.name })}
                    </span>
                  </div>
                ))}
                <svg className="pointer-events-none absolute inset-0 text-muted-foreground" width={layout.width} height={layout.height} aria-hidden="true">
                  {layout.edges.map((pe) => {
                    const e = map.edges.find((x) => x.key === pe.key)
                    return pe.segments.map(([x1, y1, x2, y2], i) => (
                      <line key={`${pe.key}-${i}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.5} strokeLinecap="round" strokeDasharray={e?.public_only ? '4 4' : undefined} />
                    ))
                  })}
                </svg>
                {layout.nodes.map((p) => {
                  const n = nodeByKey.get(p.key)!
                  const isSelected = selected?.kind === 'node' && selected.key === n.key
                  if (n.kind === 'person') {
                    return (
                      <button
                        key={n.key}
                        type="button"
                        onClick={() => setSelected({ kind: 'node', key: n.key })}
                        className={cn('absolute flex items-center gap-2 rounded-lg px-2 text-left hover:bg-secondary/60', isSelected && 'bg-secondary')}
                        style={{ left: p.x, top: p.y, width: CARD_W, height: CARD_H }}
                      >
                        <span aria-hidden="true" className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-secondary text-xs font-semibold text-strong">
                          {initials(n.name)}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-strong" data-ph-mask="">{n.name}</span>
                          <span className="block text-xs text-muted-foreground">{t('person')}</span>
                        </span>
                      </button>
                    )
                  }
                  return (
                    <button
                      key={n.key}
                      type="button"
                      onClick={() => setSelected({ kind: 'node', key: n.key })}
                      className={cn(
                        'absolute flex flex-col justify-center rounded-lg px-3 text-left',
                        n.company_id ? 'bg-control shadow-raised hover:shadow-raised-hover' : 'border border-dashed border-border bg-background hover:bg-secondary/60',
                        isSelected && 'bg-secondary',
                      )}
                      style={{ left: p.x, top: p.y, width: CARD_W, height: CARD_H }}
                    >
                      <span className="block w-full truncate text-sm font-medium text-strong" data-ph-mask="">{n.name}</span>
                      <span className="block w-full truncate text-xs tabular-nums text-muted-foreground">{nodeMeta(n)}</span>
                    </button>
                  )
                })}
                {layout.edges.map((pe) => {
                  const e = map.edges.find((x) => x.key === pe.key)!
                  return (
                    <button
                      key={`chip-${pe.key}`}
                      type="button"
                      onClick={() => setSelected({ kind: 'edge', key: e.key })}
                      className="absolute flex h-5 min-w-[52px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-md bg-background px-1.5 text-xs font-medium tabular-nums text-strong shadow-raised hover:shadow-raised-hover"
                      style={{ left: pe.label.x, top: pe.label.y }}
                      aria-label={t('edge_title', { owner: nodeByKey.get(e.owner)?.name ?? '', owned: nodeByKey.get(e.owned)?.name ?? '' })}
                    >
                      {shareLabel(e)}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
              <table className="stagger-enter w-full border-collapse text-sm">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('col_owner')}</th>
                    <th className={TH_CLASS}>{t('col_company')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_share')}</th>
                    <th className={TH_CLASS}>{t('col_source')}</th>
                  </tr>
                </thead>
                <tbody>
                  {map.edges.map((e) => (
                    <tr key={e.key} className="cursor-pointer hover:bg-secondary/35" onClick={() => setSelected({ kind: 'edge', key: e.key })}>
                      <td className={TD_CLASS} data-ph-mask="">{nodeByKey.get(e.owner)?.name}</td>
                      <td className={TD_CLASS} data-ph-mask="">{nodeByKey.get(e.owned)?.name}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{shareLabel(e)}</td>
                      <td className={cn(TD_CLASS, 'text-muted-foreground')}>{t(`source_short_${e.sources[0]!.kind}`)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <SlideOver open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <SlideOverContent aria-describedby={undefined}>
          {selectedNode && (
            <>
              <SlideOverHeader title={selectedNode.name} />
              <SlideOverBody className="space-y-6 p-5">
                <p className="text-xs text-muted-foreground">
                  {[nodeMeta(selectedNode), selectedNode.kind === 'company' ? (selectedNode.company_id ? t('in_accounted') : t('not_in_accounted')) : null].filter(Boolean).join(' · ')}
                </p>
                {(['owned_by', 'owns'] as const).map((side) => {
                  const rows = map!.edges.filter((e) => (side === 'owned_by' ? e.owned : e.owner) === selectedNode.key)
                  if (rows.length === 0) return null
                  return (
                    <section key={side} className="space-y-1">
                      <h3 className={H2_CLASS}>{t(side)}</h3>
                      {rows.map((e) => (
                        <button key={e.key} type="button" onClick={() => setSelected({ kind: 'edge', key: e.key })} className="-mx-2 flex h-11 w-[calc(100%+1rem)] items-center gap-3 border-b-hairline px-2 text-left text-sm hover:bg-secondary/35">
                          <span className="min-w-0 flex-1 truncate" data-ph-mask="">{nodeByKey.get(side === 'owned_by' ? e.owner : e.owned)?.name}</span>
                          <span className="tabular-nums">{shareLabel(e)}</span>
                          {e.public_only && <span className="text-xs text-muted-foreground">{t('public_only')}</span>}
                        </button>
                      ))}
                    </section>
                  )
                })}
              </SlideOverBody>
              {selectedNode.kind === 'company' && (selectedNode.company_id ? !selectedNode.active : selectedNode.org_number) && (
                <SlideOverFooter>
                  {selectedNode.company_id ? (
                    <Button onClick={() => void performCompanySwitch(selectedNode.company_id!, { destination: '/bolaget/koncern' })}>{t('open_company')}</Button>
                  ) : (
                    <Button asChild>
                      <a href={ADD_COMPANY_HREF}>{t('add_to_accounted')}</a>
                    </Button>
                  )}
                </SlideOverFooter>
              )}
            </>
          )}
          {selectedEdge && (
            <>
              <SlideOverHeader title={t('edge_title', { owner: nodeByKey.get(selectedEdge.owner)?.name ?? '', owned: nodeByKey.get(selectedEdge.owned)?.name ?? '' })} />
              <SlideOverBody className="space-y-4 p-5">
                <p className="text-xs text-muted-foreground">{selectedEdge.public_only ? t('public_only_note') : t('own_record_note')}</p>
                <section className="space-y-1">
                  <h3 className={H2_CLASS}>{t('sources')}</h3>
                  {selectedEdge.sources.map((s, i) => (
                    <p key={i} className="-mx-2 flex min-h-11 items-center border-b-hairline px-2 text-sm">
                      {sourceLine(s)}
                    </p>
                  ))}
                </section>
              </SlideOverBody>
            </>
          )}
        </SlideOverContent>
      </SlideOver>

      {addOpen && (
        <GroupLinkDialog
          link={null}
          onClose={() => setAddOpen(false)}
          onSaved={async () => {
            setAddOpen(false)
            toast({ title: t('link_added') })
            await load()
          }}
        />
      )}
    </div>
  )
}
