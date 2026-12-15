'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { useToast } from '@/components/ui/use-toast'
import { BolagetHeader } from '@/components/bolaget/BolagetHeader'
import { ADD_COMPANY_HREF } from '@/components/settings/company-deletion'
import { CompanyTile } from '@/components/dashboard/CompanySwitcher'
import { companyInitials } from '@/components/dashboard/company-initials'
import { ArrowsPointingOutIcon, MagnifyingGlassMinusIcon, MagnifyingGlassPlusIcon, XMarkIcon } from '@/components/icons'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatDateLong } from '@/lib/utils'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { performCompanySwitch } from '@/lib/company/switch-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { GroupMap as GroupMapData, GroupMapEdge, GroupMapNode, GroupMapSource } from '@/lib/commitments/group-map'
import { CARD_H, CARD_W, layoutGroupMap } from '@/lib/commitments/group-map-layout'
import { companiesToAdd, groupSmallOwners, mapShareDigits, type OwnersGroup } from '@/lib/commitments/group-map-view'
import { GroupLinkDialog } from './CommitmentDialogs'

type View = 'map' | 'list'
type Selection = { kind: 'node'; key: string } | { kind: 'edge'; key: string } | { kind: 'group'; key: string } | null
type Rect = { x: number; y: number; w: number; h: number }

const H2_CLASS = 'text-xs font-medium text-muted-foreground'
/** The details panel's width on the map, and the room the map keeps clear for it. */
const INSPECTOR_W = 340
const INSPECTOR_ROOM = INSPECTOR_W + 24

/** "25-50 %", "> 50 %" or "100 %" from a register band; the band itself when it holds no number. */
function bandShort(band: string, t: ReturnType<typeof useTranslations>): string {
  // Only a band written in words ("Mer än 25 procent men högst 50 procent") has its limits in it; a bare code does not.
  if (!/procent|%/i.test(band)) return t('band')
  const nums = band.match(/\d+/g)
  if (nums && nums.length >= 2) return t('band_range', { from: nums[0], to: nums[1] })
  // "100 %" is the whole of it; only "Mer än 25 %" is a floor.
  if (nums && nums.length === 1) return /mer än|more than|över|over/i.test(band) ? t('band_over', { from: nums[0] }) : t('pct', { value: nums[0] })
  return t('band')
}

/** What the provider read, said the way the page says it; an unknown kind is just "public". */
const PUBLIC_LABELS: Record<string, string> = { Minutes: 'label_minutes', AnnualReport: 'label_annual_report', Bolagsverket: 'label_bolagsverket' }

/** The line from a card of grouped owners to the company they own. */
const groupEdgeKey = (g: Pick<OwnersGroup, 'key' | 'owned'>) => `${g.key}>${g.owned}`
/** A group outline's colour, opaque: what sits on the outline (its name, a share) covers the line behind it without standing out. */
const ON_BAND_BG = 'bg-[color-mix(in_srgb,var(--color-secondary)_50%,var(--color-background))]'

/** A line through its bends, with each corner rounded. */
function roundedPath(segments: ReadonlyArray<readonly [number, number, number, number]>, radius = 8): string {
  if (segments.length === 0) return ''
  const pts: Array<[number, number]> = [[segments[0]![0], segments[0]![1]], ...segments.map(([, , x, y]) => [x, y] as [number, number])]
  let d = `M ${pts[0]![0]} ${pts[0]![1]}`
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1]!
    const [x, y] = pts[i]!
    const [nx, ny] = pts[i + 1]!
    const inLen = Math.hypot(x - px, y - py)
    const outLen = Math.hypot(nx - x, ny - y)
    const r = Math.min(radius, inLen / 2, outLen / 2)
    d += ` L ${x - ((x - px) / inLen) * r} ${y - ((y - py) / inLen) * r} Q ${x} ${y} ${x + ((nx - x) / outLen) * r} ${y + ((ny - y) / outLen) * r}`
  }
  const last = pts[pts.length - 1]!
  return `${d} L ${last[0]} ${last[1]}`
}

type Viewport = { scale: number; x: number; y: number }
const MIN_SCALE = 0.3
const MAX_SCALE = 2
/** A map that fits at this size or larger opens whole; a bigger one opens at OPEN_SCALE on its group. */
const MIN_OPEN_FIT = 0.7
const OPEN_SCALE = 0.85

/** Marks what floats over the map (its bars, the details panel): a press there never drags the map. */
const FLOAT_ATTR = { 'data-map-float': '' }
const isFloat = (target: EventTarget | null) => target instanceof Element && target.closest('[data-map-float]') !== null

/**
 * The map's canvas: it opens fitted to the space, is dragged to move around
 * (or scrolled with a trackpad), and zooms with its buttons or a pinch. A
 * press that does not drag clears the selection; what is selected is moved
 * into view beside the details panel.
 */
function MapCanvas({ width, height, focusX, reveal, rightInset, onBackground, labels, legend, aside, children }: {
  width: number
  height: number
  focusX: number
  reveal: Rect | null
  rightInset: number
  onBackground: () => void
  labels: { zoomIn: string; zoomOut: string; fit: string }
  legend: ReactNode
  aside: ReactNode
  children: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<Viewport | null>(null)
  const [gliding, setGliding] = useState(false)
  const drag = useRef<{ px: number; py: number; x: number; y: number; moved: boolean } | null>(null)

  const whole = useCallback((el: HTMLDivElement): Viewport => {
    const scale = Math.max(MIN_SCALE, Math.min(1, (el.clientWidth - 48) / width, (el.clientHeight - 48) / height))
    return { scale, x: (el.clientWidth - width * scale) / 2, y: Math.max(24, (el.clientHeight - height * scale) / 3) }
  }, [width, height])

  const fit = useCallback(() => {
    if (!box.current) return
    setGliding(true)
    setView(whole(box.current))
  }, [whole])

  // It opens whole when that stays readable, else at OPEN_SCALE centred on the group: measured on the frame after layout.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = box.current
      if (!el) return
      const fitted = whole(el)
      setView(fitted.scale >= MIN_OPEN_FIT ? fitted : { scale: OPEN_SCALE, x: el.clientWidth / 2 - focusX * OPEN_SCALE, y: 24 })
    })
    return () => cancelAnimationFrame(frame)
  }, [whole, focusX])

  // The selected card or line moves into view, clear of the details panel and the bottom bar.
  useEffect(() => {
    if (!reveal) return
    const frame = requestAnimationFrame(() => {
      const el = box.current
      if (!el) return
      setGliding(true)
      setView((v) => {
        if (!v) return v
        const left = reveal.x * v.scale + v.x
        const right = (reveal.x + reveal.w) * v.scale + v.x
        const top = reveal.y * v.scale + v.y
        const bottom = (reveal.y + reveal.h) * v.scale + v.y
        let dx = 0
        let dy = 0
        if (right > el.clientWidth - rightInset - 24) dx = el.clientWidth - rightInset - 24 - right
        if (left + dx < 24) dx = 24 - left
        if (top < 24) dy = 24 - top
        else if (bottom > el.clientHeight - 64) dy = el.clientHeight - 64 - bottom
        return dx === 0 && dy === 0 ? v : { ...v, x: v.x + dx, y: v.y + dy }
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [reveal, rightInset])

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    setView((v) => {
      const el = box.current
      if (!v || !el) return v
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor))
      const ox = cx ?? el.clientWidth / 2
      const oy = cy ?? el.clientHeight / 2
      return { scale, x: ox - (ox - v.x) * (scale / v.scale), y: oy - (oy - v.y) * (scale / v.scale) }
    })
  }, [])

  // A trackpad scroll moves the map and a pinch zooms it; the listener is not passive, so the page itself stays put.
  // Over the details panel the wheel scrolls the panel.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (isFloat(e.target)) return
      e.preventDefault()
      setGliding(false)
      if (e.ctrlKey) {
        const rect = el.getBoundingClientRect()
        zoomAt(Math.exp(-e.deltaY / 200), e.clientX - rect.left, e.clientY - rect.top)
      } else {
        setView((v) => v && { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY })
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt])

  return (
    <div
      ref={box}
      className="relative h-[calc(100dvh-220px)] min-h-[420px] cursor-grab touch-none select-none overflow-hidden active:cursor-grabbing"
      onPointerDown={(e) => {
        if (!view || isFloat(e.target) || (e.target as HTMLElement).closest('button')) return
        setGliding(false)
        drag.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y, moved: false }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        if (Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) > 3) d.moved = true
        setView((v) => v && { ...v, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py })
      }}
      onPointerUp={() => {
        const d = drag.current
        drag.current = null
        if (d && !d.moved) onBackground()
      }}
      onPointerCancel={() => { drag.current = null }}
    >
      <div
        className={cn('absolute left-0 top-0 origin-top-left', gliding && 'transition-transform duration-300 ease-emphasized')}
        style={{ width, height, transform: view ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})` : undefined, visibility: view ? 'visible' : 'hidden' }}
        onTransitionEnd={() => setGliding(false)}
      >
        {children}
      </div>
      <div {...FLOAT_ATTR} className={cn(POPOVER_SURFACE_CLASS, 'absolute bottom-3 left-3 flex items-center gap-0.5 p-1')}>
        <Button variant="ghost" size="icon" aria-label={labels.zoomOut} title={labels.zoomOut} onClick={() => { setGliding(true); zoomAt(1 / 1.25) }}>
          <MagnifyingGlassMinusIcon className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon" aria-label={labels.zoomIn} title={labels.zoomIn} onClick={() => { setGliding(true); zoomAt(1.25) }}>
          <MagnifyingGlassPlusIcon className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon" aria-label={labels.fit} title={labels.fit} onClick={fit}>
          <ArrowsPointingOutIcon className="h-4 w-4" />
        </Button>
        <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-line" />
        {legend}
      </div>
      {aside}
    </div>
  )
}

/** The details of what is selected, floating over the map's right side so the map stays in view. */
function Inspector({ head, footer, closeLabel, onClose, children }: { head: ReactNode; footer: ReactNode; closeLabel: string; onClose: () => void; children: ReactNode }) {
  return (
    <div
      {...FLOAT_ATTR}
      role="region"
      aria-label={closeLabel}
      className={cn(POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS, 'absolute right-3 top-3 z-10 flex max-h-[calc(100%-24px)] cursor-default flex-col overflow-hidden')}
      style={{ width: INSPECTOR_W }}
    >
      <div className="flex items-start gap-3 px-4 pb-3 pt-4">
        <div className="min-w-0 flex-1">{head}</div>
        <Button variant="ghost" size="icon" className="-mr-1.5 -mt-1" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
          <XMarkIcon className="h-4 w-4" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pb-4">{children}</div>
      {footer && <div className="flex justify-end gap-2 border-t-hairline px-4 py-3">{footer}</div>}
    </div>
  )
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

/** A person is a round avatar, a company in Accounted its filled tile, any other company a dashed tile. */
function NodeTile({ node }: { node: GroupMapNode }) {
  if (node.kind === 'person') {
    return (
      <span aria-hidden="true" className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-secondary text-[11px] font-semibold leading-none text-strong">
        {initials(node.name)}
      </span>
    )
  }
  if (node.company_id) return <CompanyTile name={node.name} />
  return (
    <span aria-hidden="true" className="flex h-5 w-5 flex-none items-center justify-center rounded-md border border-dashed border-muted-foreground/45 text-[11px] font-semibold leading-none tracking-tight text-foreground/80">
      {companyInitials(node.name)}
    </span>
  )
}

/**
 * The Koncern page: the reader's companies, who owns them and what they own,
 * as a map (owners above what they own) or a list of the links. A company's
 * owners come from its aktiebok when it holds every share, else from public
 * data, fetched once per tree and kept 30 days; what a person adds always
 * shows. The map draws a company's largest owners one by one and the rest on
 * one card (group-map-view.ts); the list shows every owner. A share in grey
 * is public data only; a dashed company is not in Accounted. Nothing is posted.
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
  // A phone opens the list (the map needs room to read); a choice the person makes stays.
  const viewChosen = useRef(false)

  const numberLocale = locale === 'en' ? 'en-GB' : 'sv-SE'
  const pct = useMemo(() => new Intl.NumberFormat(numberLocale, { maximumFractionDigits: 2 }), [numberLocale])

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
      if (!viewChosen.current && window.matchMedia('(max-width: 767px)').matches) setView('list')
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

  // Esc closes the details on the map (the list's drawer closes itself).
  useEffect(() => {
    if (!selected || view !== 'map') return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelected(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, view])

  const nodeByKey = useMemo(() => new Map((map?.nodes ?? []).map((n) => [n.key, n])), [map])
  const edgeByKey = useMemo(() => new Map((map?.edges ?? []).map((e) => [e.key, e])), [map])
  // The map draws a company's largest owners one by one and the rest on one card; the list shows every owner.
  const mapView = useMemo(() => (map ? groupSmallOwners(map.nodes, map.edges) : null), [map])
  const groupByKey = useMemo(() => new Map((mapView?.groups ?? []).map((g) => [g.key, g])), [mapView])
  const groupByEdgeKey = useMemo(() => new Map((mapView?.groups ?? []).map((g) => [groupEdgeKey(g), g])), [mapView])
  /** A share in words. With no figure the list and the details say it is not stated; a line on the map just says owner. */
  const shareLabel = useCallback((e: Pick<GroupMapEdge, 'capital_pct' | 'shares' | 'band'>, unknown?: string): string => {
    if (e.capital_pct !== null) return t('pct', { value: pct.format(e.capital_pct) })
    if (e.shares !== null) return t('shares', { count: e.shares })
    if (e.band) return bandShort(e.band, t)
    return unknown ?? t('share_not_stated')
  }, [pct, t])
  /** A share on a line of the map: short, so it fits beside the line; the details show it in full. */
  const mapPct = useCallback((value: number) => t('pct', { value: new Intl.NumberFormat(numberLocale, mapShareDigits(value)).format(value) }), [numberLocale, t])
  /** The share each line on the map carries, by the line's key; a grouped owners' line with no figure carries none. */
  const mapLabels = useMemo(() => {
    const out = new Map<string, string>()
    for (const e of mapView?.edges ?? []) out.set(e.key, e.capital_pct !== null ? mapPct(e.capital_pct) : shareLabel(e, t('owner')))
    for (const g of mapView?.groups ?? []) if (g.capital_pct !== null) out.set(groupEdgeKey(g), mapPct(g.capital_pct))
    return out
  }, [mapView, mapPct, shareLabel, t])
  const layout = useMemo(() => {
    if (!mapView) return null
    // Drawn widths (text-xs, a share with its padding), so the layout keeps shares and a group's name clear of each other and of the lines.
    const labelWidth = (key: string) => Math.ceil((mapLabels.get(key)?.length ?? 0) * 6.5) + 8
    return layoutGroupMap(
      [...mapView.nodes.map((n) => ({ key: n.key, name: n.name, groupNameWidth: Math.ceil(t('group_band', { name: n.name }).length * 6.5) })), ...mapView.groups.map((g) => ({ key: g.key, name: g.key }))],
      [
        ...mapView.edges.map((e) => ({ key: e.key, owner: e.owner, owned: e.owned, weight: e.capital_pct, shares: e.shares, majority: (e.capital_pct ?? 0) > 50 && nodeByKey.get(e.owner)?.kind === 'company', labelWidth: labelWidth(e.key) })),
        ...mapView.groups.map((g) => ({ key: groupEdgeKey(g), owner: g.key, owned: g.owned, weight: g.capital_pct, majority: false, labelWidth: labelWidth(groupEdgeKey(g)) })),
      ],
    )
  }, [mapView, nodeByKey, mapLabels, t])

  // What a selection touches stays lit; the rest of the map steps back.
  const lit = useMemo(() => {
    if (!map || !selected) return null
    if (selected.kind === 'group') {
      const g = groupByKey.get(selected.key)
      return { nodes: new Set(g ? [g.key, g.owned] : []), edges: new Set(g ? [groupEdgeKey(g)] : []) }
    }
    if (selected.kind === 'edge') {
      const e = edgeByKey.get(selected.key)
      const g = groupByEdgeKey.get(selected.key)
      return { nodes: new Set(e ? [e.owner, e.owned] : g ? [g.key, g.owned] : []), edges: new Set([selected.key]) }
    }
    const touching = map.edges.filter((e) => e.owner === selected.key || e.owned === selected.key)
    // A company's grouped owners light their card; an owner on that card lights it too.
    const groups = (mapView?.groups ?? []).filter((g) => g.owned === selected.key || g.owners.includes(selected.key))
    return {
      nodes: new Set([selected.key, ...touching.flatMap((e) => [e.owner, e.owned]), ...groups.flatMap((g) => [g.key, g.owned])]),
      edges: new Set([...touching.map((e) => e.key), ...groups.map(groupEdgeKey)]),
    }
  }, [map, mapView, selected, edgeByKey, groupByKey, groupByEdgeKey])

  // Everything the selection lights moves into view, so the panel never covers a card it talks about.
  const reveal = useMemo<Rect | null>(() => {
    if (!layout || !lit) return null
    const ps = layout.nodes.filter((n) => lit.nodes.has(n.key))
    if (ps.length === 0) return null
    const x = Math.min(...ps.map((p) => p.x))
    const y = Math.min(...ps.map((p) => p.y))
    return { x, y, w: Math.max(...ps.map((p) => p.x + CARD_W)) - x, h: Math.max(...ps.map((p) => p.y + CARD_H)) - y }
  }, [layout, lit])

  /** The list reads by owner: each owner's holdings together, the largest share first. */
  const nameOf = (key: string) => nodeByKey.get(key)?.name ?? ''
  const byOwner = (a: GroupMapEdge, b: GroupMapEdge) =>
    nameOf(a.owner).localeCompare(nameOf(b.owner), numberLocale, { numeric: true }) || (b.capital_pct ?? -1) - (a.capital_pct ?? -1) || nameOf(a.owned).localeCompare(nameOf(b.owned), numberLocale, { numeric: true })

  // Only the group's own companies are offered: an investor's company with a small stake is not the reader's to add.
  const outside = useMemo(() => (map ? companiesToAdd(map.nodes, map.edges) : []), [map])
  const addable = useMemo(() => new Set(outside.map((n) => n.key)), [outside])

  const nodeMeta = (n: GroupMapNode): string => {
    if (n.kind === 'person') return t('person')
    if (n.org_number) return formatOrgNumberDisplay(n.org_number)
    if (n.company_id) return t('in_accounted')
    return n.country && n.country !== 'SE' ? new Intl.DisplayNames([locale === 'en' ? 'en' : 'sv'], { type: 'region' }).of(n.country) ?? n.country : ''
  }

  const companyName = (companyId: string): string => map?.nodes.find((n) => n.company_id === companyId)?.name ?? ''

  const sourceWhere = (s: GroupMapSource): string => {
    const company = companyName(s.company_id)
    if (s.kind === 'aktiebok') return t('source_aktiebok', { company })
    if (s.kind === 'group_link') return t('source_group_link', { company })
    return s.label && PUBLIC_LABELS[s.label] ? t('source_public', { label: t(PUBLIC_LABELS[s.label]!) }) : t('source_public_plain')
  }
  const sourceWhat = (s: GroupMapSource): string => s.capital_pct !== null
    ? [t('capital', { value: pct.format(s.capital_pct) }), s.votes_pct !== null && s.votes_pct !== s.capital_pct ? t('votes', { value: pct.format(s.votes_pct) }) : null].filter(Boolean).join(', ')
    : s.shares !== null ? t('shares', { count: s.shares }) : s.band ?? ''
  const sourceWhen = (s: GroupMapSource): string => (s.as_of ? t('as_of', { date: formatDateLong(s.as_of, locale) }) : '')
  /** "Årsredovisning · 31 dec. 2025": where a share comes from, short enough for a row. */
  const sourceShort = (s: GroupMapSource): string => {
    const label = s.kind === 'public' && s.label && PUBLIC_LABELS[s.label] ? t(PUBLIC_LABELS[s.label]!) : t(`source_short_${s.kind}`)
    return [label.charAt(0).toUpperCase() + label.slice(1), s.as_of ? formatDateLong(s.as_of, locale) : null].filter(Boolean).join(' · ')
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
  const selectedEdge = selected?.kind === 'edge' ? edgeByKey.get(selected.key) ?? null : null
  const selectedGroup = selected?.kind === 'group' ? groupByKey.get(selected.key) ?? null : null

  // One set of details, shown in the floating panel on the map and in the drawer over the list.
  const nodeHead = (n: GroupMapNode, title: boolean) => (
    <div className="flex items-center gap-3">
      <NodeTile node={n} />
      <div className="min-w-0">
        {title && <p className="truncate text-base font-medium text-strong" data-ph-mask="">{n.name}</p>}
        <p className="date-figures truncate text-xs text-muted-foreground">
          {[nodeMeta(n), n.kind === 'company' && n.org_number ? (n.company_id ? t('in_accounted') : t('not_in_accounted')) : null].filter(Boolean).join(' · ')}
        </p>
      </div>
    </div>
  )

  /** One link in the details: the card at its other end, where the share comes from, and the share. */
  const linkRow = (e: GroupMapEdge, otherKey: string): ReactNode => {
    const other = nodeByKey.get(otherKey)
    if (!other) return null
    const main = e.sources[0]
    return (
      <button
        key={e.key}
        type="button"
        onClick={() => setSelected({ kind: 'node', key: other.key })}
        className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-secondary/60"
      >
        <NodeTile node={other} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-strong" data-ph-mask="">{other.name}</span>
          {main && <span className="block truncate text-xs text-muted-foreground">{sourceShort(main)}</span>}
        </span>
        <span className={cn('date-figures text-sm', e.public_only ? 'text-muted-foreground' : 'font-medium text-strong')}>{shareLabel(e)}</span>
      </button>
    )
  }

  const groupTitle = (g: OwnersGroup): string => t('owners_group_title', { company: nodeByKey.get(g.owned)?.name ?? '' })
  const groupBody = (g: OwnersGroup) => (
    <section className="space-y-1">
      {g.edges.map((key, i) => {
        const e = edgeByKey.get(key)
        return e ? linkRow(e, g.owners[i]!) : null
      })}
    </section>
  )
  const groupSub = (g: OwnersGroup): string => g.capital_pct !== null
    ? t('owners_group_sub', { count: g.owners.length, share: t('pct', { value: pct.format(g.capital_pct) }) })
    : t('owners_group_count', { count: g.owners.length })

  const nodeBody = (n: GroupMapNode) => (
    <>
      {(['owned_by', 'owns'] as const).map((side) => {
        const rows = (map?.edges ?? []).filter((e) => (side === 'owned_by' ? e.owned : e.owner) === n.key)
        if (rows.length === 0) return null
        return (
          <section key={side} className="space-y-1">
            <h3 className={H2_CLASS}>{t(side)}</h3>
            {rows.map((e) => linkRow(e, side === 'owned_by' ? e.owner : e.owned))}
          </section>
        )
      })}
    </>
  )

  const nodeAction = (n: GroupMapNode): ReactNode => {
    if (n.kind !== 'company') return null
    if (n.company_id) {
      return n.active ? null : <Button onClick={() => void performCompanySwitch(n.company_id!, { destination: '/bolaget/koncern' })}>{t('open_company')}</Button>
    }
    return n.org_number && addable.has(n.key) ? (
      <Button asChild>
        <a href={n.pick ? `/onboarding?pick=${encodeURIComponent(n.pick)}` : ADD_COMPANY_HREF}>{t('add_to_accounted')}</a>
      </Button>
    ) : null
  }

  const edgeTitle = (e: GroupMapEdge): string => {
    const owner = nodeByKey.get(e.owner)?.name ?? ''
    const owned = nodeByKey.get(e.owned)?.name ?? ''
    return e.capital_pct === null && e.shares === null && !e.band ? t('edge_title', { owner, owned }) : t('edge_sentence', { owner, share: shareLabel(e), owned })
  }

  const edgeBody = (e: GroupMapEdge) => (
    <>
      <section className="space-y-1">
        <h3 className={H2_CLASS}>{t('sources')}</h3>
        {e.sources.map((s, i) => (
          <div key={i} className="py-1.5">
            <p className="text-sm text-strong">{sourceWhere(s)}</p>
            <p className="text-xs text-muted-foreground">{[sourceWhat(s), sourceWhen(s)].filter(Boolean).join(' · ')}</p>
          </div>
        ))}
      </section>
      <p className="text-xs text-muted-foreground">{e.public_only ? t('public_only_note') : t('own_record_note')}</p>
    </>
  )

  const legend = (
    <span className="flex items-center gap-3 pl-0.5 pr-2 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span aria-hidden="true" className="h-3 w-3 rounded-sm bg-primary/88" />
        {t('in_accounted')}
      </span>
      <span className="flex items-center gap-1.5">
        <span aria-hidden="true" className="h-3 w-3 rounded-sm border border-dashed border-muted-foreground/45" />
        {t('not_in_accounted')}
      </span>
      <span>{t('legend_public')}</span>
    </span>
  )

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
            onChange={(v) => { viewChosen.current = true; setSelected(null); setView(v) }}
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
            <MapCanvas
              width={layout.width}
              height={layout.height}
              focusX={layout.bands[0] ? layout.bands[0].x + layout.bands[0].w / 2 : layout.width / 2}
              reveal={reveal}
              rightInset={selected ? INSPECTOR_ROOM : 0}
              onBackground={() => setSelected(null)}
              labels={{ zoomIn: t('zoom_in'), zoomOut: t('zoom_out'), fit: t('zoom_fit') }}
              legend={legend}
              aside={
                selectedNode ? (
                  <Inspector head={nodeHead(selectedNode, true)} footer={nodeAction(selectedNode)} closeLabel={t('close')} onClose={() => setSelected(null)}>
                    {nodeBody(selectedNode)}
                  </Inspector>
                ) : selectedEdge ? (
                  <Inspector head={<p className="text-base font-medium text-strong" data-ph-mask="">{edgeTitle(selectedEdge)}</p>} footer={null} closeLabel={t('close')} onClose={() => setSelected(null)}>
                    {edgeBody(selectedEdge)}
                  </Inspector>
                ) : selectedGroup ? (
                  <Inspector
                    head={
                      <div className="min-w-0">
                        <p className="truncate text-base font-medium text-strong" data-ph-mask="">{groupTitle(selectedGroup)}</p>
                        <p className="date-figures truncate text-xs text-muted-foreground">{groupSub(selectedGroup)}</p>
                      </div>
                    }
                    footer={null}
                    closeLabel={t('close')}
                    onClose={() => setSelected(null)}
                  >
                    {groupBody(selectedGroup)}
                  </Inspector>
                ) : null
              }
            >
              <div className="relative stagger-enter" style={{ width: layout.width, height: layout.height }}>
                {layout.bands.map((b) => (
                  <div key={`band-${b.key}`} className="absolute rounded-xl bg-secondary/50" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
                    {/* A card inside the outline that is not in the group stands on the page's own background. */}
                    {b.holes.map((h) => (
                      <div key={`${h.x}:${h.y}`} className="absolute rounded-xl bg-background" style={{ left: h.x, top: h.y, width: h.w, height: h.h }} />
                    ))}
                  </div>
                ))}
                {layout.loose && (
                  <span className="absolute -translate-y-1/2 whitespace-nowrap text-xs text-muted-foreground" style={{ left: layout.loose.x, top: layout.loose.y }}>
                    {t('loose_caption')}
                  </span>
                )}
                <svg className="pointer-events-none absolute inset-0 text-foreground" width={layout.width} height={layout.height} aria-hidden="true">
                  {[...layout.edges]
                    .sort((a, b) => Number(lit?.edges.has(a.key) ?? false) - Number(lit?.edges.has(b.key) ?? false))
                    .map((pe) => {
                      const on = lit?.edges.has(pe.key) ?? false
                      return (
                        <path
                          key={pe.key}
                          d={roundedPath(pe.segments)}
                          fill="none"
                          stroke="currentColor"
                          strokeOpacity={lit ? (on ? 0.7 : 0.1) : 0.28}
                          strokeWidth={on ? 1.5 : 1.25}
                          strokeLinecap="round"
                          className="transition-[stroke-opacity] duration-150 ease-out"
                        />
                      )
                    })}
                </svg>
                {/* A group's name over the lines, on the outline's colour: a line that leaves the group across it passes behind it. */}
                {layout.bands.map((b) => (
                  <span
                    key={`band-name-${b.key}`}
                    className={cn('absolute -translate-y-1/2 truncate whitespace-nowrap rounded-md px-1 text-xs font-medium text-foreground/80', ON_BAND_BG)}
                    style={{ left: b.x + b.nameX - 4, top: b.y + b.h - 18, maxWidth: b.nameW + 8 }}
                    title={t('group_band', { name: b.name })}
                    data-ph-mask=""
                  >
                    {t('group_band', { name: b.name })}
                  </span>
                ))}
                {layout.nodes.map((p) => {
                  const group = groupByKey.get(p.key)
                  if (group) {
                    const isSelected = selected?.kind === 'group' && selected.key === group.key
                    return (
                      <button
                        key={group.key}
                        type="button"
                        onClick={() => setSelected(isSelected ? null : { kind: 'group', key: group.key })}
                        aria-pressed={isSelected}
                        className={cn(
                          'absolute flex items-center gap-2.5 rounded-lg bg-control px-3 text-left shadow-raised transition-[opacity,box-shadow,background-color] duration-150 ease-out hover:shadow-raised-hover',
                          isSelected && 'ring-2 ring-strong/70',
                          lit && !lit.nodes.has(group.key) && 'opacity-40',
                        )}
                        style={{ left: p.x, top: p.y, width: CARD_W, height: CARD_H }}
                      >
                        <span aria-hidden="true" className="flex h-5 min-w-5 flex-none items-center justify-center rounded-full bg-secondary px-1 text-[11px] font-semibold leading-none text-strong">
                          +{group.owners.length}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-strong">{t('owners_group_name')}</span>
                          <span className="date-figures block truncate text-xs text-muted-foreground">{groupSub(group)}</span>
                        </span>
                      </button>
                    )
                  }
                  const n = nodeByKey.get(p.key)!
                  const isSelected = selected?.kind === 'node' && selected.key === n.key
                  const ghost = n.kind === 'company' && !n.company_id
                  const sub = n.kind === 'person' ? t('person') : ghost ? t('not_in_accounted') : nodeMeta(n)
                  return (
                    <button
                      key={n.key}
                      type="button"
                      onClick={() => setSelected(isSelected ? null : { kind: 'node', key: n.key })}
                      aria-pressed={isSelected}
                      className={cn(
                        'absolute flex items-center gap-2.5 rounded-lg px-3 text-left transition-[opacity,box-shadow,background-color] duration-150 ease-out',
                        ghost ? 'border border-dashed border-muted-foreground/45 bg-background hover:bg-secondary/35' : 'bg-control shadow-raised hover:shadow-raised-hover',
                        isSelected && 'ring-2 ring-strong/70',
                        lit && !lit.nodes.has(n.key) && 'opacity-40',
                      )}
                      style={{ left: p.x, top: p.y, width: CARD_W, height: CARD_H }}
                    >
                      <NodeTile node={n} />
                      <span className="min-w-0">
                        <span className={cn('block truncate text-sm font-medium', ghost ? 'text-foreground/80' : 'text-strong')} data-ph-mask="">{n.name}</span>
                        <span className="date-figures block truncate text-xs text-muted-foreground">{sub}</span>
                      </span>
                    </button>
                  )
                })}
                {layout.edges.map((pe) => {
                  const group = groupByEdgeKey.get(pe.key)
                  const e = group ? null : edgeByKey.get(pe.key)
                  if (!group && !e) return null
                  const text = mapLabels.get(pe.key)
                  if (!text) return null
                  const isSelected = group ? selected?.kind === 'group' && selected.key === group.key : selected?.kind === 'edge' && selected.key === e!.key
                  const onBand = layout.bands.some((b) => pe.label.x > b.x && pe.label.x < b.x + b.w && pe.label.y > b.y && pe.label.y < b.y + b.h)
                  return (
                    <button
                      key={`share-${pe.key}`}
                      type="button"
                      onClick={() => setSelected(isSelected ? null : group ? { kind: 'group', key: group.key } : { kind: 'edge', key: e!.key })}
                      aria-pressed={isSelected}
                      className={cn(
                        // A background, so a line that passes behind never runs through the figure.
                        'date-figures absolute -translate-y-1/2 whitespace-nowrap rounded-md px-1 text-xs font-medium transition-opacity duration-150 ease-out hover:bg-secondary/60',
                        onBand ? ON_BAND_BG : 'bg-background',
                        (group ? group.public_only : e!.public_only) ? 'text-muted-foreground' : 'text-strong',
                        isSelected && 'bg-secondary text-strong',
                        lit && !lit.edges.has(pe.key) && 'opacity-40',
                      )}
                      style={{ left: pe.label.x + 3, top: pe.label.y }}
                      aria-label={group ? groupTitle(group) : edgeTitle(e!)}
                    >
                      {text}
                    </button>
                  )
                })}
              </div>
            </MapCanvas>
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
                  {[...map.edges].sort(byOwner).map((e) => (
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

      <SlideOver open={view === 'list' && selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <SlideOverContent aria-describedby={undefined}>
          {selectedNode && (
            <>
              <SlideOverHeader title={selectedNode.name} />
              <SlideOverBody className="space-y-6 p-5">
                {nodeHead(selectedNode, false)}
                {nodeBody(selectedNode)}
              </SlideOverBody>
              {nodeAction(selectedNode) && <SlideOverFooter>{nodeAction(selectedNode)}</SlideOverFooter>}
            </>
          )}
          {selectedEdge && (
            <>
              <SlideOverHeader title={edgeTitle(selectedEdge)} />
              <SlideOverBody className="space-y-6 p-5">{edgeBody(selectedEdge)}</SlideOverBody>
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
